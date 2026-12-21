import type { FieldsQuery, Page, PaginationQuery, ProviderEntityType, SelectFields, SortQuery } from "@reelvault/sdk/common";
import { eq } from "drizzle-orm";
import type { SQLiteColumn, SQLiteUpdateSetSource } from "drizzle-orm/sqlite-core";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTables, DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { parseStandardQuery, type QueryMap } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { findPageWithQueryMap } from "@/integrations/drizzle-orm/query/table-access/reads.reader";
import { defineRepository } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import type {
	SchemaTable,
	TableAccess,
	TableInsertValue,
	TableSelect,
} from "@/integrations/drizzle-orm/query/table-access/table-access.types";
import { createLocalStableKey } from "@/integrations/drizzle-orm/utils/stable-key.utils";
import { defineFindByIdForRead, type ReadByIdParams } from "@/repositories/shared/find-by-id-for-read.utils";
import { unique } from "@/utils/array/array.utils";

import { type NamedProviderEntity, processNamedEntities, upsertNamedEntities } from "./provider-entity-sync.writer";

/** Named-entity tables this factory supports — a union lets the internal inserts/selects resolve their column shapes. */
type NamedEntityTableName = "genres" | "keywords" | "companies";

export interface NamedEntityRepositoryConfig<
	TTableName extends NamedEntityTableName,
	TProviderTableName extends DatabaseTables,
	TFilters extends object,
	TSorting extends SortQuery,
> {
	/** Concrete table object, exposed as `table` for provider-sync upserts. */
	table: SchemaTable[NamedEntityTableName] & { id: SQLiteColumn; name: SQLiteColumn; stableKey: SQLiteColumn };
	/** Table access for the entity table. */
	entity: TableAccess<TTableName>;
	/** Table access for the provider junction table — only its `insert` is exposed. */
	providerEntity: TableAccess<TProviderTableName>;
	/** Provider-sync discriminator; also the local stable-key namespace for the entity name. */
	entityType: ProviderEntityType;
	entityLabel: string;
	/** Provider junction insert — the FK column (genreId/keywordId/companyId) is entity-specific. */
	insertProviderLinks: (links: Array<{ entityId: string; providerId: string }>, tx?: DatabaseTransaction) => Promise<void>;
	/** metadata ↔ entity link insert — the FK column is entity-specific. */
	insertMetadataLinks: (params: { metadataId: string; entityIds: string[]; tx?: DatabaseTransaction | undefined }) => Promise<void>;
	queryMap: QueryMap<TFilters, TSorting>;
}

/** The stored row with its timestamps serialized for the SDK DTO. */
export type WireEntityRow<TTableName extends NamedEntityTableName> = Omit<TableSelect<TTableName>, "createdAt" | "updatedAt"> & {
	createdAt: string;
	updatedAt: string;
};

/** Serializes a full stored row's timestamps into its SDK DTO shape. */
function toWireEntityRow<TTableName extends NamedEntityTableName>(row: TableSelect<TTableName>): WireEntityRow<TTableName> {
	const { createdAt, updatedAt, ...rest } = row;

	return { ...rest, createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString() };
}

/** Find-or-create keyed by a unique name column; the one path every name-keyed entity uses. */
export async function findOrCreateByNameKey<TTable extends DatabaseTables>(
	access: TableAccess<TTable>,
	{
		nameColumn,
		name,
		values,
		tx,
	}: {
		nameColumn: SQLiteColumn;
		name: string;
		values: TableInsertValue<TTable>;
		tx?: DatabaseTransaction | undefined;
	},
): Promise<TableSelect<TTable> | undefined> {
	return await access.findOrCreate({ where: eq(nameColumn, name), values, tx });
}

/**
 * Shared shape of the named-entity repositories (genres, keywords, companies):
 * full table-access delegation, paginated admin listing, the read-after-write
 * CRUD quartet consumed by DictionaryCrudService, the find-or-create seam and
 * the provider-sync `process`. The entity-specific schema table, name column,
 * stable-key namespace and junction-link inserts come in through the config.
 */
export function defineNamedEntityRepository<
	TTableName extends NamedEntityTableName,
	TProviderTableName extends DatabaseTables,
	TFilters extends object,
	TSorting extends SortQuery,
>(config: NamedEntityRepositoryConfig<TTableName, TProviderTableName, TFilters, TSorting>) {
	const { entity, providerEntity, entityType } = config;
	const nameColumn = config.table.name;
	type EntityRow = TableSelect<TTableName>;

	const findOrCreateByName = async ({
		name,
		values,
		tx,
	}: {
		name: string;
		values: { name: string };
		tx?: DatabaseTransaction | undefined;
	}): Promise<EntityRow | undefined> => {
		const client = databaseFactory.getClient({ tx });
		const [created] = await client
			.insert(config.table)
			.values({ ...values, stableKey: createLocalStableKey({ namespace: entityType, value: name }) })
			.onConflictDoNothing()
			.returning();
		if (created) return created;

		const [existing] = await client.select().from(config.table).where(eq(nameColumn, name)).limit(1);

		return existing;
	};

	return defineRepository(entity, {
		insertProviders: providerEntity.insert,

		findPage: async <F extends string>(
			query?: PaginationQuery & FieldsQuery<F> & TFilters & TSorting,
		): Promise<Page<SelectFields<WireEntityRow<TTableName>, F>>> => {
			const page = await findPageWithQueryMap({
				access: entity,
				queryMap: config.queryMap,
				query,
				findMany: async (params) => {
					const { fields: _fields, ...rest } = params;

					return (await entity.findMany(rest)).map((row: EntityRow) => toWireEntityRow(row));
				},
			});
			const fields = parseFields({ fields: query?.fields });

			return { ...page, data: page.data.map((row: WireEntityRow<TTableName>) => applyFields<WireEntityRow<TTableName>, F>(row, fields)) };
		},

		findByIdForRead: defineFindByIdForRead<WireEntityRow<TTableName>>(async <F extends string>(params: ReadByIdParams<F>) => {
			const row = await entity.findById({ primaryId: params.primaryId, tx: params.tx });
			if (!row) return;

			return applyFields<WireEntityRow<TTableName>, F>(toWireEntityRow(row), params.fields);
		}),

		createAndRead: async <F extends string>(
			body: { name: string },
			query?: FieldsQuery<F>,
		): Promise<SelectFields<WireEntityRow<TTableName>, F> | undefined> => {
			const { fields } = parseStandardQuery(query);
			const created = await findOrCreateByName({ name: body.name, values: body });

			return created ? applyFields<WireEntityRow<TTableName>, F>(toWireEntityRow(created), fields) : undefined;
		},

		updateAndRead: async <F extends string>(
			entityId: string,
			body: SQLiteUpdateSetSource<SchemaTable[TTableName]>,
			query?: FieldsQuery<F>,
		): Promise<SelectFields<WireEntityRow<TTableName>, F> | undefined> => {
			const { fields } = parseStandardQuery(query);
			const updated = await entity.updateAndReturn({ primaryId: entityId, values: body });

			return updated ? applyFields<WireEntityRow<TTableName>, F>(toWireEntityRow(updated), fields) : undefined;
		},

		findOrCreateByName,

		process: async ({
			metadataId,
			providerName,
			items,
			tx,
		}: {
			metadataId: string;
			providerName: string;
			items: NamedProviderEntity[] | undefined;
			tx?: DatabaseTransaction | undefined;
		}): Promise<void> => {
			await processNamedEntities({
				items,
				providerName,
				entityType: config.entityType,
				entityLabel: config.entityLabel,
				tx,
				insertEntities: async (entities) => await upsertNamedEntities(config.table, entities, tx),
				persistAssociations: async (associations) => {
					const uniqueEntityIds = unique(associations, ({ entityId }) => entityId);
					await config.insertProviderLinks(
						associations.flatMap(({ entityId, providerId }) => (providerId ? [{ entityId, providerId }] : [])),
						tx,
					);
					await config.insertMetadataLinks({ metadataId, entityIds: uniqueEntityIds, tx });
				},
			});
		},
	});
}
