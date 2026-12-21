import type { FieldsQuery, Page, PaginationQuery, Season, SeasonFilters, SeasonSorting, SelectFields } from "@reelvault/sdk/common";
import { and, asc, eq, ne, or, type SQL, sql } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { excludedColumn } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { filterEquals, filterLike } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import { buildOrderBy, buildWhereConditions, type QueryMap, resolveSortOrder } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { applySorting, withTiebreaker } from "@/integrations/drizzle-orm/query/parsing/sorting.parser";
import { type FindFirstReadParams, type PrimaryIdReadParams, selectByPrimaryId } from "@/integrations/drizzle-orm/query/primary-id.reader";
import { findPageWithQueryMap } from "@/integrations/drizzle-orm/query/table-access/reads.reader";
import {
	defineRepository,
	defineTableAccess,
	parseFieldsForRead,
} from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import { upsertByStableKeyIdentity } from "@/integrations/drizzle-orm/query/upsert-by-identity.writer";
import { createChildStableKey } from "@/integrations/drizzle-orm/utils/stable-key.utils";
import { buildContentRatingPolicyFilter, type ContentRatingPolicyFilter } from "@/repositories/catalog/metadata-filters.utils";

const seasons = defineTableAccess("seasons", {
	primaryKeyColumn: "id",
});

/** The public season filters plus the server-derived rating ceiling, which a client query can never set. */
type SeasonListFilters = SeasonFilters & { contentRatingPolicy?: ContentRatingPolicyFilter | undefined };

interface SeasonReadOptions {
	contentRatingPolicy?: ContentRatingPolicyFilter | undefined;
}

/** A season is visible only when its title passes the ceiling. */
function seasonVisibilityFilter(policy: ContentRatingPolicyFilter): SQL {
	return sql`${schema.seasons.metadataId} IN (SELECT ${schema.metadata.id} FROM ${schema.metadata} WHERE ${buildContentRatingPolicyFilter(policy)})`;
}

const seasonQueryMap: QueryMap<SeasonListFilters, SeasonSorting> = {
	filters: {
		contentRatingPolicy: (value: ContentRatingPolicyFilter) => seasonVisibilityFilter(value),
		metadataId: (value: string) => filterEquals(schema.seasons.metadataId, value),
		name: (value: string) => filterLike(schema.seasons.name, value),
		seasonNumber: (value: number) => filterEquals(schema.seasons.seasonNumber, value),
		airDate: (value: string) => filterLike(schema.seasons.airDate, value),
		status: (value: string) => filterLike(schema.seasons.status, value),
	},
	orderBy: {
		name: schema.seasons.name,
		seasonNumber: schema.seasons.seasonNumber,
		airDate: schema.seasons.airDate,
		status: schema.seasons.status,
		createdAt: schema.seasons.createdAt,
		updatedAt: schema.seasons.updatedAt,
	},
	defaults: { sortBy: "seasonNumber", sortOrder: "asc" },
};

/** Serializes a stored season row's timestamps into its SDK DTO shape. */
function toWireSeasonRow(row: typeof schema.seasons.$inferSelect): Season {
	const { createdAt, updatedAt, ...rest } = row;

	return { ...rest, createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString() };
}

const overrides = {
	async findPage<F extends string>(
		query?: PaginationQuery & FieldsQuery<F> & SeasonFilters & SeasonSorting,
		options?: SeasonReadOptions,
	): Promise<Page<SelectFields<Season, F>>> {
		const listQuery = options?.contentRatingPolicy === undefined ? query : { ...query, contentRatingPolicy: options.contentRatingPolicy };
		const page = await findPageWithQueryMap({
			access: seasons,
			queryMap: seasonQueryMap,
			query: listQuery,
			findMany: async (params) => {
				const { fields: _fields, ...rest } = params;

				return (await seasons.findMany(rest)).map((row) => toWireSeasonRow(row));
			},
		});
		const fields = parseFields({ fields: query?.fields });

		return { ...page, data: page.data.map((row) => applyFields<Season, F>(row, fields)) };
	},

	async findByIdForRead<F extends string>(
		id: string,
		query?: FieldsQuery<F>,
		contentRatingPolicy?: ContentRatingPolicyFilter,
	): Promise<SelectFields<Season, F> | undefined> {
		const fields = parseFieldsForRead(query);
		if (contentRatingPolicy === undefined) return await getSeasonsRepository().findByPrimaryId({ primaryId: id, fields });

		return await getSeasonsRepository().findFirst({
			where: and(eq(schema.seasons.id, id), seasonVisibilityFilter(contentRatingPolicy)),
			fields,
		});
	},

	/** All seasons for a metadata row (raw rows, no relations), in season order. */
	async findByMetadataId(metadataId: string) {
		return await getSeasonsRepository().selectMany({
			where: eq(seasons.table.metadataId, metadataId),
			orderBy: asc(seasons.table.seasonNumber),
		});
	},

	/**
	 * The first `limit` seasons of a title plus whether another page exists.
	 * One lookahead row replaces the count statement a page total needs; the
	 * where and order are built exactly as `findPage` builds its first page.
	 */
	async findFirstPageByMetadataId(metadataId: string, limit: number) {
		const where = buildWhereConditions({ metadataId }, seasonQueryMap.filters);
		const orderBy = buildOrderBy(undefined, seasonQueryMap.orderBy, seasonQueryMap.defaults);
		const tiebreakerOrder = resolveSortOrder(undefined, seasonQueryMap.defaults);
		const ordered = orderBy
			? withTiebreaker(orderBy, seasons.primaryKeyColumn, tiebreakerOrder)
			: applySorting(seasons.primaryKeyColumn, tiebreakerOrder);
		const rows = await getSeasonsRepository().selectMany({ where, orderBy: ordered, limit: limit + 1 });

		return { data: rows.slice(0, limit), hasMore: rows.length > limit };
	},

	/** A season by its metadata row and number. */
	async findByMetadataAndNumber(metadataId: string, seasonNumber: number) {
		return await getSeasonsRepository().findFirst({
			where: and(eq(seasons.table.metadataId, metadataId), eq(seasons.table.seasonNumber, seasonNumber)),
		});
	},

	async findOrCreateByIdentity({
		metadataId,
		seasonNumber,
		metadataStableKey,
		values,
		tx,
	}: {
		metadataId: string;
		seasonNumber: number;
		metadataStableKey?: string | null | undefined;
		values: Omit<typeof schema.seasons.$inferInsert, "stableKey"> & { stableKey?: string };
		tx?: DatabaseTransaction | undefined;
	}) {
		const stableKey = createChildStableKey({
			namespace: "season",
			parentNamespace: "metadata",
			parentId: metadataId,
			parentStableKey: metadataStableKey,
			suffix: `:${seasonNumber}`,
		});

		return await upsertByStableKeyIdentity(seasons, {
			stableKey,
			values: { ...values, stableKey },
			identityWhere: and(eq(seasons.table.metadataId, metadataId), eq(seasons.table.seasonNumber, seasonNumber)),
			setWhere: or(
				ne(seasons.table.metadataId, excludedColumn(seasons.table.metadataId)),
				ne(seasons.table.seasonNumber, excludedColumn(seasons.table.seasonNumber)),
			),
			reconcileValues: { ...values, stableKey },
			tx,
		});
	},

	async findByPrimaryId<F extends string>(params: PrimaryIdReadParams<F>): Promise<SelectFields<Season, F> | undefined> {
		return await selectByPrimaryId(seasons, (readParams) => getSeasonsRepository().findFirst(readParams), params);
	},

	async findFirst<F extends string>(params: FindFirstReadParams<F>): Promise<SelectFields<Season, F> | undefined> {
		const row = await seasons.selectFirst({ where: params.where, tx: params.tx });
		if (!row) return undefined;

		return applyFields<Season, F>(
			{ ...row, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() },
			params.fields,
		);
	},

	/**
	 * Chunked CASE update for provider syncs: one statement per chunk assigns
	 * per-row values, and rows that omit a field keep their stored value. Replaces
	 * one autocommit UPDATE per changed season.
	 */
	async updateManyFields(
		updates: ReadonlyArray<{
			id: string;
			values: Partial<Pick<typeof schema.seasons.$inferInsert, "name" | "overview" | "airDate" | "status">>;
		}>,
	): Promise<void> {
		await seasons.updateManyFields({
			columns: {
				name: seasons.table.name,
				overview: seasons.table.overview,
				airDate: seasons.table.airDate,
				status: seasons.table.status,
			},
			updates,
			touchUpdatedAt: true,
		});
	},
};

export const seasonsRepository = defineRepository(seasons, overrides);

/** Methods dispatch through the singleton: the lint rule forbids referencing the const before its definition. */
function getSeasonsRepository() {
	return seasonsRepository;
}
