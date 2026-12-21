import type { FieldsConfig, ProviderEntityType } from "@reelvault/sdk/common";
import { and, eq, getTableColumns, type SQL, sql } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { createPreparedQuery } from "@/integrations/drizzle-orm/query/prepared-queries.utils";
import { projectionFor, selectManyWithFields } from "@/integrations/drizzle-orm/query/table-access/field-projection.utils";
import { defineTableAccess } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

export const metadataCast = defineTableAccess("metadataCast", {
	primaryKeyColumn: "personId",
});
export const metadataCollections = defineTableAccess("metadataCollections", {
	primaryKeyColumn: "collectionId",
});
export const metadataCompanies = defineTableAccess("metadataCompanies", {
	primaryKeyColumn: "companyId",
});
export const metadataCrew = defineTableAccess("metadataCrew", {
	primaryKeyColumn: "personId",
});
export const metadataGenres = defineTableAccess("metadataGenres", {
	primaryKeyColumn: "genreId",
});
export const metadataImages = defineTableAccess("metadataImages", {
	primaryKeyColumn: "imageId",
});
export const metadataKeywords = defineTableAccess("metadataKeywords", {
	primaryKeyColumn: "keywordId",
});
export const metadataProviders = defineTableAccess("metadataProviders", {
	primaryKeyColumn: "providerId",
});
export const metadataRatings = defineTableAccess("metadataRatings", {
	primaryKeyColumn: "metadataId",
});

export async function findMetadataProvider({
	providerId,
	externalId,
	name,
	entityType,
	tx,
}: {
	providerId?: string | undefined;
	externalId?: string | undefined;
	name?: string | undefined;
	entityType?: ProviderEntityType | undefined;
	tx?: DatabaseTransaction | undefined;
}) {
	const client = databaseFactory.getClient({ tx });
	let where: SQL | undefined;
	if (providerId) {
		where = eq(metadataProviders.table.providerId, providerId);
	} else if (externalId && name && entityType) {
		where = and(eq(schema.providers.externalId, externalId), eq(schema.providers.name, name), eq(schema.providers.entityType, entityType));
	}

	if (!where)
		throw new DomainError("validation", "Metadata provider lookup requires a provider ID or a complete external identity", {
			code: "metadata_provider_lookup_requires",
		});

	const [existingLink] = await client
		.select({ metadata: schema.metadata })
		.from(schema.metadata)
		.innerJoin(metadataProviders.table, eq(metadataProviders.table.metadataId, schema.metadata.id))
		.innerJoin(schema.providers, eq(metadataProviders.table.providerId, schema.providers.id))
		.where(where)
		.limit(1);

	return existingLink;
}

/** Falls back to the primary provider when no explicit link list is supplied, and de-duplicates by (name, externalId). */
export function normalizeProviderLinks(
	primaryProviderName: string,
	primaryExternalId: string,
	providers?: ReadonlyArray<{ name: string; externalId: string }>,
): Array<{ name: string; externalId: string }> {
	const source = providers && providers.length > 0 ? providers : [{ name: primaryProviderName, externalId: primaryExternalId }];
	const seen = new Set<string>();
	const links: Array<{ name: string; externalId: string }> = [];
	for (const provider of source) {
		const key = `${provider.name}\u0000${provider.externalId}`;
		if (seen.has(key)) continue;

		seen.add(key);
		links.push({ name: provider.name, externalId: provider.externalId });
	}

	return links;
}

export const metadataTable = defineTableAccess("metadata", {
	primaryKeyColumn: "id",
});

export const metadataColumns = getTableColumns(schema.metadata);

// Fixed-shape PK read for hot paths: one prepared query per connection, reused across calls.
export const preparedFindRootsById = createPreparedQuery((client) =>
	client
		.select()
		.from(schema.metadata)
		.where(eq(schema.metadata.id, sql.placeholder("id")))
		.limit(1)
		.prepare(),
);

/** Args shared by selectMetadata and the public findMany/findManyWithCursor. */
export interface MetadataSelectArgs<F extends string> {
	fields?: FieldsConfig<F> | undefined;
	where?: SQL | undefined;
	orderBy?: SQL | undefined;
	limit?: number | undefined;
	offset?: number | undefined;
	/** Keeps rows matching this predicate ahead of the rest, each side in `orderBy` order (see findPage). */
	partitionBy?: SQL | undefined;
	requiredFields?: Array<keyof typeof metadataColumns> | undefined;
	/** Relation names to load; every relation the projection asks for when absent. */
	relations?: ReadonlySet<string> | undefined;
	tx?: DatabaseTransaction | undefined;
}

/** The new-content badge reads these columns from the raw row, so every page loads them whatever the caller projects. */
const NEW_CONTENT_SOURCE_COLUMNS: Array<keyof typeof metadataColumns> = ["type", "createdAt", "latestMediaCreatedAt"];

export function selectMetadata<F extends string>(args: MetadataSelectArgs<F>): Promise<Array<typeof schema.metadata.$inferSelect>>;

export async function selectMetadata({
	fields,
	where,
	orderBy,
	limit,
	offset,
	requiredFields,
	tx,
	partitionBy,
}: MetadataSelectArgs<string>): Promise<unknown[]> {
	if (partitionBy && orderBy && limit !== undefined) {
		return await selectPartitionedMetadata({ partitionBy, fields, where, orderBy, limit, offset, requiredFields, tx });
	}

	// `id` is always required; `createdAt` is added by cursor-mode callers so
	// the keyset cursor can be built from the projected row.
	return await selectManyWithFields(metadataTable, {
		fields,
		required: ["id", ...NEW_CONTENT_SOURCE_COLUMNS, ...(requiredFields ?? [])],
		where,
		orderBy,
		limit,
		offset,
		tx,
	});
}

/**
 * One offset page of an ORDER BY partition: matching rows first, the rest
 * after, each side in the base order. `ORDER BY CASE ...` has to sort the whole
 * catalog in a TEMP B-TREE before LIMIT applies; two index-ordered branches
 * with their own early LIMIT stop once the page is filled. Each branch must
 * produce offset+limit rows on its own, because the merged page can start
 * inside either one. The projection is built once and shared by both branches.
 * UNION ALL returns the left branch's rows before the right branch's, so the
 * result is exactly the old CASE partition order.
 */
async function selectPartitionedMetadata({
	partitionBy,
	fields,
	where,
	orderBy,
	limit,
	offset = 0,
	requiredFields,
	tx,
}: MetadataSelectArgs<string> & { partitionBy: SQL; orderBy: SQL; limit: number }): Promise<unknown[]> {
	const client = databaseFactory.getClient({ tx });
	const selection =
		projectionFor(metadataTable, fields, ["id", ...NEW_CONTENT_SOURCE_COLUMNS, ...(requiredFields ?? [])]) ?? metadataColumns;
	const branch = (condition: SQL, alias: string) =>
		client.select().from(
			client
				.select(selection)
				.from(schema.metadata)
				.where(and(where, condition))
				.orderBy(orderBy)
				.limit(limit + offset)
				.as(alias),
		);
	const page = branch(partitionBy, "unwatched_rows")
		.unionAll(branch(sql`not (${partitionBy})`, "watched_rows"))
		.limit(limit);

	if (offset > 0) return await page.offset(offset);

	return await page;
}

/** Flat metadata row (no relations) — the DTO returned by `findRootsById`. */
export type MetadataRootRow = typeof schema.metadata.$inferSelect;

export const logger = createLogger("MetadataRepository");
