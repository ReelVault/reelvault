import type {
	CollectionFilters,
	CollectionSorting,
	CollectionWithRelations,
	CreateCollection,
	FieldsConfig,
	FieldsQuery,
	PaginationQuery,
	SelectFields,
	UpdateCollection,
} from "@reelvault/sdk/common";
import type { ProviderResultCollection } from "@reelvault/sdk/plugin";
import { and, eq, getTableColumns, inArray, sql } from "drizzle-orm";

import { systemSettingsStore } from "@/config/system-settings.store";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { createPageResponse, type PageResponseWithHasMore } from "@/integrations/drizzle-orm/query/pagination.utils";
import { applyFields, applyFieldsToPartialRow, includesField } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { filterLike } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import {
	buildOrderBy,
	buildWhereConditions,
	parseStandardQuery,
	parseWithFilters,
	type QueryMap,
	resolveSortOrder,
} from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { withTiebreaker } from "@/integrations/drizzle-orm/query/parsing/sorting.parser";
import { forEachChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import {
	defineRepository,
	defineTableAccess,
	parseFieldsForRead,
} from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import type { ProjectedSelectParams } from "@/integrations/drizzle-orm/query/table-access/table-access.types";
import { runInTransaction } from "@/integrations/drizzle-orm/query/transaction.utils";
import { loadNamedRelation } from "@/integrations/drizzle-orm/utils/named-relation.reader";
import { createLocalStableKey } from "@/integrations/drizzle-orm/utils/stable-key.utils";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { findOrCreateByNameKey } from "@/repositories/catalog/named-entity-repository.factory";
import { processNamedEntities, upsertNamedEntities } from "@/repositories/catalog/provider-entity-sync.writer";
import type { ReadByIdParams } from "@/repositories/shared/find-by-id-for-read.utils";
import { chunk, groupBy, toMap, unique } from "@/utils/array/array.utils";

import { findQualifyingCollectionPage } from "./listing.reader";
import { loadMetadataPreviews } from "./previews.reader";

const collections = defineTableAccess("collections", {
	primaryKeyColumn: "id",
});
const collectionProviders = defineTableAccess("collectionProviders", {
	primaryKeyColumn: "collectionId",
});

/**
 * Rows per `CASE` statement in `updateManualOrder`. SQLite evaluates the
 * `WHEN` chain for every row, so a statement's cost grows with rows ×
 * branches: measured per-row cost scales with the chunk cap (a 2000-row
 * update at the generic cap took ~12× the per-row time of the ≤100-row
 * shape, with no difference at or below 100 rows), as in
 * `updateManyFieldsById`.
 */
const CASE_UPDATE_CHUNK_SIZE = 100;

/** Collapses duplicate ids the way one `CASE` statement resolved them: the first sort order per id wins. */
function mergeDuplicateOrders(
	entries: ReadonlyArray<{ metadataId: string; sortOrder: number }>,
): Array<{ metadataId: string; sortOrder: number }> {
	const byId = new Map<string, { metadataId: string; sortOrder: number }>();
	for (const entry of entries) {
		if (!byId.has(entry.metadataId)) byId.set(entry.metadataId, entry);
	}

	return [...byId.values()];
}

export const collectionQueryMap: QueryMap<CollectionFilters, CollectionSorting> = {
	filters: {
		name: (value: string) => filterLike(schema.collections.name, value),
		minItems: () => {
			/* intentionally empty */
		},
	},
	orderBy: {
		name: schema.collections.name,
		createdAt: schema.collections.createdAt,
		updatedAt: schema.collections.updatedAt,
	},
	defaults: { sortBy: "name", sortOrder: "asc" },
};

/** Relation loads a read may skip; an omitted option keeps the fields-driven default. */
interface CollectionReadRelations {
	includeProviders?: boolean | undefined;
	includeMetadataCount?: boolean | undefined;
	includePosterImages?: boolean | undefined;
}

function loadCollectionById<F extends string>(
	params: ReadByIdParams<F> & { relations?: CollectionReadRelations | undefined },
): Promise<SelectFields<CollectionWithRelations, F> | undefined> {
	return getCollectionRepository().findById(params);
}

const overrides = {
	async findPage<F extends string>(
		query?: PaginationQuery & FieldsQuery<F> & CollectionFilters & CollectionSorting,
	): Promise<PageResponseWithHasMore<SelectFields<CollectionWithRelations, F>>> {
		const { pagination, fields, filters, sorting } = parseWithFilters<F, CollectionFilters, CollectionSorting>(query);
		const where = buildWhereConditions(filters, collectionQueryMap.filters);
		const baseOrderBy = buildOrderBy(sorting, collectionQueryMap.orderBy, collectionQueryMap.defaults);
		// Tiebreaker keeps offset pagination deterministic for non-unique keys.
		let orderBy: typeof baseOrderBy | undefined;
		if (baseOrderBy) {
			orderBy = withTiebreaker(baseOrderBy, collections.table.id, resolveSortOrder(sorting, collectionQueryMap.defaults));
		}
		const minItems = filters?.minItems ?? systemSettingsStore.get("collections.minimalToShow");

		// Page rows and the qualifying total share one statement; the window count
		// sees the filtered set before LIMIT/OFFSET.
		const page = await findQualifyingCollectionPage({
			where,
			minItems,
			orderBy,
			limit: pagination.limit,
			offset: pagination.offset,
		});
		const { rows: pageRows, total } = page;
		if (total === 0) return createPageResponse({ total: 0, pagination, data: [] });
		if (pageRows.length === 0) return createPageResponse({ total, pagination, data: [] });

		// The page query already ordered/limited the rows, so they hydrate directly
		// instead of being re-read by id through findMany (one statement less).
		const data = await hydrateRelations(pageRows, fields);

		return createPageResponse({ total, pagination, data });
	},

	async findByIdForRead<F extends string>(id: string, query?: FieldsQuery<F>, relations?: CollectionReadRelations) {
		return await loadCollectionById({ primaryId: id, fields: parseFieldsForRead(query), relations });
	},

	async findByName(name: string) {
		return await collections.selectFirst({ where: eq(collections.table.name, name) });
	},

	async createAndRead<F extends string>(
		body: CreateCollection,
		query?: FieldsQuery<F>,
	): Promise<SelectFields<CollectionWithRelations, F> | undefined> {
		const { fields } = parseStandardQuery(query);
		const collection = await getCollectionRepository().findOrCreateByName({ name: body.name, values: body });
		if (!collection) return undefined;

		const loadRelations =
			includesField(fields, "providers") || includesField(fields, "metadataCount") || includesField(fields, "posterImages");

		if (loadRelations) {
			return await getCollectionRepository().findById({ primaryId: collection.id, fields });
		}

		return applyFields<CollectionWithRelations, F>(
			{
				...collection,
				createdAt: collection.createdAt.toISOString(),
				updatedAt: collection.updatedAt.toISOString(),
				providers: [],
				metadataCount: 0,
				posterImages: [],
			},
			fields,
		);
	},

	async updateAndRead<F extends string>(
		collectionId: string,
		body: UpdateCollection,
		query?: FieldsQuery<F>,
	): Promise<SelectFields<CollectionWithRelations, F> | undefined> {
		const { fields } = parseStandardQuery(query);
		const [collection] = await collections.updateReturning({ primaryId: collectionId, values: body });
		if (!collection) return undefined;

		const [hydrated] = await hydrateRelations([collection], fields);

		return hydrated;
	},

	async findMany<F extends string>({
		fields,
		where,
		orderBy,
		limit,
		offset,
		tx,
	}: ProjectedSelectParams<F>): Promise<Array<SelectFields<CollectionWithRelations, F>>> {
		const data = await collections.selectMany({ where, orderBy, limit, offset, tx });

		return hydrateRelations(data, fields, tx);
	},

	async findById<F extends string>({
		primaryId,
		fields,
		tx,
		relations,
	}: {
		primaryId: string;
		fields: FieldsConfig<F>;
		tx?: DatabaseTransaction | undefined;
		relations?: CollectionReadRelations | undefined;
	}): Promise<SelectFields<CollectionWithRelations, F> | undefined> {
		const collection = await collections.selectFirstById({ primaryId, tx });
		if (!collection) return undefined;

		const [hydrated] = await hydrateRelations([collection], fields, tx, relations);

		return hydrated;
	},

	async findOrCreateByName({ name, values, tx }: { name: string; values: CreateCollection; tx?: DatabaseTransaction }) {
		return await findOrCreateByNameKey(collections, {
			nameColumn: collections.table.name,
			name,
			values: { ...values, stableKey: createLocalStableKey({ namespace: "collection", value: name }) },
			tx,
		});
	},

	async updateManualOrder({ collectionId, metadataIds, tx }: { collectionId: string; metadataIds: string[]; tx?: DatabaseTransaction }) {
		if (metadataIds.length === 0) return;

		await runInTransaction(tx, async (targetTx) => {
			const client = databaseFactory.getClient({ tx: targetTx });
			const entries = metadataIds.map((metadataId, sortOrder) => ({ metadataId, sortOrder }));
			// Duplicate resolution stays per `queryChunkSize` block, so a duplicate in
			// a later block still overwrites an earlier one exactly as the sequential
			// statements did; only the execution chunk shrinks. Merging first makes
			// the result independent of that smaller chunk, and `sortOrder` carries
			// the original index so merged duplicates keep their first position.
			// Every statement stays in the transaction `runInTransaction` opened
			// or joined.
			await forEachChunked(entries, async (block) => {
				for (const chunkEntries of chunk(mergeDuplicateOrders(block), CASE_UPDATE_CHUNK_SIZE)) {
					const sqlCases = chunkEntries.map(
						(entry) => sql`WHEN ${schema.metadataCollections.metadataId} = ${entry.metadataId} THEN ${entry.sortOrder}`,
					);
					await client
						.update(schema.metadataCollections)
						.set({
							sortOrder: sql`CASE ${sql.join(sqlCases, sql` `)} ELSE ${schema.metadataCollections.sortOrder} END`,
						})
						.where(
							and(
								eq(schema.metadataCollections.collectionId, collectionId),
								inArray(
									schema.metadataCollections.metadataId,
									chunkEntries.map((entry) => entry.metadataId),
								),
							),
						);
				}
			});
		});
	},

	async process({
		metadataId,
		providerName,
		collections: providerCollections,
		tx,
	}: {
		metadataId: string;
		providerName: string;
		collections?: ProviderResultCollection[] | undefined;
		tx?: DatabaseTransaction | undefined;
	}) {
		await processNamedEntities({
			items: providerCollections,
			providerName,
			entityType: "collection",
			entityLabel: "collections",
			tx,
			context: { metadataId },
			insertEntities: async (items) => await upsertNamedEntities(collections.table, items, tx),
			persistAssociations: async (associations) => {
				const uniqueEntityIds = unique(associations, ({ entityId }) => entityId);
				const nextSortOrders = await nextManualSortOrders(uniqueEntityIds, tx);
				await collectionProviders.insert({
					values: associations.flatMap(({ entityId, providerId }) => (providerId ? [{ collectionId: entityId, providerId }] : [])),
					tx,
				});
				await metadataRepository.insertCollections({
					values: uniqueEntityIds.map((entityId) => ({
						metadataId,
						collectionId: entityId,
						sortOrder: nextSortOrders.get(entityId) ?? 0,
					})),
					tx,
				});
			},
		});
	},
};

export const collectionRepository = defineRepository(collections, overrides);

/** Methods dispatch through the singleton: the lint rule forbids referencing the const before its definition. */
function getCollectionRepository() {
	return collectionRepository;
}

async function hydrateRelations<F extends string>(
	items: Array<typeof schema.collections.$inferSelect>,
	fields?: FieldsConfig<F>,
	tx?: DatabaseTransaction,
	relations?: CollectionReadRelations,
): Promise<Array<SelectFields<CollectionWithRelations, F>>> {
	const ids = items.map((c) => c.id);
	const includeProviders = relations?.includeProviders !== false && includesField(fields, "providers");
	const includeMetadataCount = relations?.includeMetadataCount !== false && includesField(fields, "metadataCount");
	const includePosterImages = relations?.includePosterImages !== false && includesField(fields, "posterImages");
	let providersByCollectionId = new Map<string, Array<typeof schema.providers.$inferSelect>>();
	if (includeProviders) providersByCollectionId = await loadProviders(ids, tx);

	// A posters-only read rides the full cached preview (the count is computed in
	// the same statement); a suppressed count is discarded when the row is built.
	const metadataByCollectionId = await loadMetadataPreviews(ids, tx, {
		withCounts: includeMetadataCount || includePosterImages,
		withPosters: includePosterImages,
	});

	if (fields?.fields.length && !includeProviders && !includeMetadataCount && !includePosterImages) {
		return items.map((item) =>
			applyFieldsToPartialRow<CollectionWithRelations, F>(
				{ ...item, createdAt: item.createdAt.toISOString(), updatedAt: item.updatedAt.toISOString() },
				fields,
			),
		);
	}

	return items.map((item) => {
		const meta = metadataByCollectionId.get(item.id);

		return applyFields<CollectionWithRelations, F>(
			{
				...item,
				createdAt: item.createdAt.toISOString(),
				updatedAt: item.updatedAt.toISOString(),
				providers: (providersByCollectionId.get(item.id) ?? []).map((provider) => ({
					...provider,
					createdAt: provider.createdAt.toISOString(),
					updatedAt: provider.updatedAt.toISOString(),
				})),
				metadataCount: includeMetadataCount ? (meta?.count ?? 0) : 0,
				posterImages: (meta?.posterImages ?? []).map((poster) => ({ imageId: poster.imageId, updatedAt: poster.updatedAt.toISOString() })),
			},
			fields,
		);
	});
}

async function nextManualSortOrders(collectionIds: string[], tx?: DatabaseTransaction): Promise<Map<string, number>> {
	if (collectionIds.length === 0) return new Map();

	const client = databaseFactory.getClient({ tx });
	const rows = await client
		.select({
			collectionId: schema.metadataCollections.collectionId,
			maxSortOrder: sql<number>`MAX(${schema.metadataCollections.sortOrder})`.mapWith(Number),
		})
		.from(schema.metadataCollections)
		.where(inArray(schema.metadataCollections.collectionId, collectionIds))
		.groupBy(schema.metadataCollections.collectionId);

	return toMap(
		rows,
		(row) => row.collectionId,
		(row) => row.maxSortOrder + 1,
	);
}

async function loadProviders(
	collectionIds: string[],
	tx?: DatabaseTransaction,
): Promise<Map<string, Array<typeof schema.providers.$inferSelect>>> {
	if (collectionIds.length === 0) return new Map();

	const rows = await loadNamedRelation(databaseFactory.getClient({ tx }), collectionIds, {
		metadataId: schema.collectionProviders.collectionId,
		junctionTable: schema.collectionProviders,
		entityColumn: schema.collectionProviders.providerId,
		entityTable: schema.providers,
		data: getTableColumns(schema.providers),
	});

	return groupBy(
		rows,
		(row) => row.metadataId,
		(row) => row.data,
	);
}
