import type {
	CursorQuery as CursorPaginationQuery,
	EpisodeFilters,
	EpisodeSorting,
	EpisodeType,
	EpisodeWithRelations,
	FieldsConfig,
	FieldsQuery,
	Page,
	PaginationQuery,
	SelectFields,
} from "@reelvault/sdk/common";
import { and, asc, eq, getTableColumns, inArray, or, type SQL, sql } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { excludedColumn } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { missingCursorRow } from "@/integrations/drizzle-orm/query/keyset/list-keyset.utils";
import { applyFields, applyFieldsToPartialRow, includesField } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { combineFilters, filterEquals, filterLike } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import { buildWhereConditions, type QueryMap } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { createPreparedQuery } from "@/integrations/drizzle-orm/query/prepared-queries.utils";
import type { PrimaryIdReadParams } from "@/integrations/drizzle-orm/query/primary-id.reader";
import { mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { selectManyWithFields } from "@/integrations/drizzle-orm/query/table-access/field-projection.utils";
import { type FindManyPageResult, findPageWithQueryMap } from "@/integrations/drizzle-orm/query/table-access/reads.reader";
import {
	defineRepository,
	defineTableAccess,
	parseFieldsForRead,
} from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import type { ProjectedSelectParams } from "@/integrations/drizzle-orm/query/table-access/table-access.types";
import { upsertByStableKeyIdentity } from "@/integrations/drizzle-orm/query/upsert-by-identity.writer";
import {
	findFirstWithMediaFiles,
	findManyWithMediaFiles,
	parseEpisodeWithMediaFiles,
	preparedEpisodeWithMediaFiles,
} from "@/integrations/drizzle-orm/utils/media-file-projection.builder";
import { createChildStableKey } from "@/integrations/drizzle-orm/utils/stable-key.utils";
import {
	buildContentRatingPolicyFilter,
	buildContentRatingPolicyFilterFor,
	type ContentRatingPolicyFilter,
} from "@/repositories/catalog/metadata-filters.utils";
import type { ReadByIdParams } from "@/repositories/shared/find-by-id-for-read.utils";
import { serializeFullRowDates, serializeRowDates, toWireMediaFile } from "@/repositories/shared/wire-serialization.utils";
import { unique } from "@/utils/array/array.utils";
import { selectPreferredMediaFile } from "@/utils/media/preferred-media-file.utils";
import { isNotNullish } from "@/utils/types/type.utils";

const PREFERRED_MEDIA_FILE_FIELDS = ["isDefault", "updatedAt"] as const;

const episodes = defineTableAccess("episodes", {
	primaryKeyColumn: "id",
});

type EpisodeRow = typeof schema.episodes.$inferSelect;

/** A series-scoped episode row with the ordering facts from its season and title. */
export type ScopedEpisodeOrderRow = EpisodeRow & {
	seasonNumber: number;
	metadataId: string;
	numberingMode: string | null;
};

export type ScopedSeriesContext = Pick<ScopedEpisodeOrderRow, "metadataId" | "numberingMode">;

type EpisodesReadClient = ReturnType<typeof databaseFactory.getClient>;

/** Fixed-shape per-show reads: prepared once per connection instead of rebuilt per request. */
const preparedEpisodesProjectedByMetadata = createPreparedQuery((client: EpisodesReadClient) =>
	client
		.select({
			id: episodes.table.id,
			stableKey: episodes.table.stableKey,
			seasonId: episodes.table.seasonId,
			imageId: episodes.table.imageId,
			episodeType: episodes.table.episodeType,
			episodeNumber: episodes.table.episodeNumber,
			absoluteNumber: episodes.table.absoluteNumber,
			title: episodes.table.title,
			overview: episodes.table.overview,
			airDate: episodes.table.airDate,
			createdAt: episodes.table.createdAt,
			updatedAt: episodes.table.updatedAt,
		})
		.from(episodes.table)
		.innerJoin(schema.seasons, eq(schema.seasons.id, episodes.table.seasonId))
		.where(eq(schema.seasons.metadataId, sql.placeholder("metadataId")))
		// No id tie-break: it forces a temp B-tree sort; the season and episode index already yields this order.
		.orderBy(schema.seasons.seasonNumber, episodes.table.episodeNumber)
		.prepare(),
);

const preparedEpisodesWithFilesByMetadata = createPreparedQuery((client: EpisodesReadClient) =>
	client
		.select({
			id: episodes.table.id,
			seasonId: episodes.table.seasonId,
			seasonNumber: schema.seasons.seasonNumber,
			episodeNumber: episodes.table.episodeNumber,
			mediaFileId: schema.mediaFiles.id,
			mediaFileIsDefault: schema.mediaFiles.isDefault,
			mediaFileSize: schema.mediaFiles.size,
			mediaFileUpdatedAt: schema.mediaFiles.updatedAt,
		})
		.from(episodes.table)
		.innerJoin(schema.seasons, eq(schema.seasons.id, episodes.table.seasonId))
		.leftJoin(schema.mediaFiles, eq(schema.mediaFiles.episodeId, episodes.table.id))
		.where(eq(schema.seasons.metadataId, sql.placeholder("metadataId")))
		// No id tie-break: it forces a temp B-tree sort; the season and episode index already yields this order.
		.orderBy(schema.seasons.seasonNumber, episodes.table.episodeNumber)
		.prepare(),
);

/** The gated single-episode read: the plain row on the same prepared footing as the media-files bundle. */
const preparedEpisodeById = createPreparedQuery((client: EpisodesReadClient) =>
	client
		.select()
		.from(episodes.table)
		.where(eq(episodes.table.id, sql.placeholder("id")))
		.prepare(),
);

/** The public episode filters plus the server-derived rating ceiling, which a client query can never set. */
type EpisodeListFilters = EpisodeFilters & { contentRatingPolicy?: ContentRatingPolicyFilter | undefined };

export interface EpisodeReadOptions {
	includeMediaFiles?: boolean | undefined;
	contentRatingPolicy?: ContentRatingPolicyFilter | undefined;
}

const scopedEpisodeColumns = {
	...getTableColumns(schema.episodes),
	seasonNumber: schema.seasons.seasonNumber,
	metadataId: schema.seasons.metadataId,
	numberingMode: schema.metadata.numberingMode,
};

/** An episode is visible only when its season's title passes the ceiling. */
function episodeVisibilityFilter(policy: ContentRatingPolicyFilter): SQL {
	return sql`${schema.episodes.seasonId} IN (SELECT ${schema.seasons.id} FROM ${schema.seasons} WHERE ${schema.seasons.metadataId} IN (SELECT ${schema.metadata.id} FROM ${schema.metadata} WHERE ${buildContentRatingPolicyFilter(policy)}))`;
}

const episodeQueryMap: QueryMap<EpisodeListFilters, EpisodeSorting> = {
	filters: {
		contentRatingPolicy: (value: ContentRatingPolicyFilter) => episodeVisibilityFilter(value),
		seasonId: (value: string) => filterEquals(schema.episodes.seasonId, value),
		metadataId: (value: string) =>
			inArray(
				schema.episodes.seasonId,
				databaseFactory.getClient().select({ id: schema.seasons.id }).from(schema.seasons).where(eq(schema.seasons.metadataId, value)),
			),
		episodeNumber: (value: number) => filterEquals(schema.episodes.episodeNumber, value),
		title: (value: string) => filterLike(schema.episodes.title, value),
		airDate: (value: string) => filterEquals(schema.episodes.airDate, value),
		type: (value: EpisodeType) => filterEquals(schema.episodes.episodeType, value),
	},
	orderBy: {
		title: schema.episodes.title,
		episodeNumber: schema.episodes.episodeNumber,
		airDate: schema.episodes.airDate,
		createdAt: schema.episodes.createdAt,
		updatedAt: schema.episodes.updatedAt,
	},
	defaults: { sortBy: "episodeNumber", sortOrder: "asc" },
};

const scopedEpisodeFilters = { ...episodeQueryMap.filters, metadataId: (value: string) => eq(schema.seasons.metadataId, value) }; // joins below already restrict to the title's seasons

function scopedWhere(filters: EpisodeFilters, options?: EpisodeReadOptions): SQL | undefined {
	const where = buildWhereConditions(filters, scopedEpisodeFilters);
	if (!options?.contentRatingPolicy) return where;

	return combineFilters([where, buildContentRatingPolicyFilterFor(schema.metadata.contentRating, options.contentRatingPolicy)]);
}

function loadEpisodeByPrimaryId<F extends string>(
	params: ReadByIdParams<F> & { includeMediaFiles?: boolean | undefined },
): Promise<SelectFields<EpisodeWithRelations, F> | undefined> {
	return getEpisodesRepository().findByPrimaryId(params);
}

const overrides = {
	async findPage<F extends string>(
		query?: PaginationQuery & CursorPaginationQuery & FieldsQuery<F> & EpisodeFilters & EpisodeSorting,
		options?: EpisodeReadOptions,
	): Promise<Page<SelectFields<EpisodeWithRelations, F>>> {
		const listQuery = options?.contentRatingPolicy === undefined ? query : { ...query, contentRatingPolicy: options.contentRatingPolicy };

		return await findPageWithQueryMap({
			access: episodes,
			queryMap: episodeQueryMap,
			query: listQuery,
			findMany: (params) => loadEpisodes({ ...params, includeMediaFiles: options?.includeMediaFiles }),
		});
	},

	async findByIdForRead<F extends string>(id: string, query?: FieldsQuery<F>, options?: EpisodeReadOptions) {
		if (options?.contentRatingPolicy === undefined) {
			return await loadEpisodeByPrimaryId({
				primaryId: id,
				fields: parseFieldsForRead(query),
				includeMediaFiles: options?.includeMediaFiles,
			});
		}
		const row = await episodes.selectFirst({
			where: and(eq(episodes.table.id, id), episodeVisibilityFilter(options.contentRatingPolicy)),
		});

		return await projectWithMediaFiles(row, {
			fields: parseFieldsForRead(query),
			includeMediaFiles: options.includeMediaFiles,
		});
	},

	/** Every scoped episode with its season number and numbering mode, in airing order so effective-order ties stay deterministic. */
	async findScopedForOrdering(filters: EpisodeFilters, options?: EpisodeReadOptions): Promise<ScopedEpisodeOrderRow[]> {
		return await databaseFactory
			.getClient()
			.select(scopedEpisodeColumns)
			.from(schema.episodes)
			.innerJoin(schema.seasons, eq(schema.seasons.id, schema.episodes.seasonId))
			.innerJoin(schema.metadata, eq(schema.metadata.id, schema.seasons.metadataId))
			.where(scopedWhere(filters, options))
			.orderBy(asc(schema.seasons.seasonNumber), asc(schema.episodes.episodeNumber), asc(schema.episodes.id));
	},

	/** The series the scoped filters resolve to: one joined row, no ordering, stops at the first match. */
	async findScopedSeriesContext(filters: EpisodeFilters, options?: EpisodeReadOptions): Promise<ScopedSeriesContext | undefined> {
		const [row] = await databaseFactory
			.getClient()
			.select({ metadataId: schema.seasons.metadataId, numberingMode: schema.metadata.numberingMode })
			.from(schema.episodes)
			.innerJoin(schema.seasons, eq(schema.seasons.id, schema.episodes.seasonId))
			.innerJoin(schema.metadata, eq(schema.metadata.id, schema.seasons.metadataId))
			.where(scopedWhere(filters, options))
			.limit(1);

		return row;
	},

	/** One limited page of the scoped order (same filters, joins and order as the full read), counted and limited in SQL; a cursor rejects an anchor outside the filtered set. */
	async findScopedPage(
		filters: EpisodeFilters,
		page: { limit: number; offset: number } | { limit: number; afterId: string },
		options?: EpisodeReadOptions,
	): Promise<{ rows: ScopedEpisodeOrderRow[]; total: number; hasMore?: boolean }> {
		const client = databaseFactory.getClient();
		const scopedPage = (extraWhere?: SQL) =>
			client
				.select(scopedEpisodeColumns)
				.from(schema.episodes)
				.innerJoin(schema.seasons, eq(schema.seasons.id, schema.episodes.seasonId))
				.innerJoin(schema.metadata, eq(schema.metadata.id, schema.seasons.metadataId))
				.where(extraWhere === undefined ? scopedWhere(filters, options) : combineFilters([scopedWhere(filters, options), extraWhere]))
				.orderBy(asc(schema.seasons.seasonNumber), asc(schema.episodes.episodeNumber), asc(schema.episodes.id));
		const countPage = () =>
			client
				.select({ total: sql<number>`count(*)`.mapWith(Number) })
				.from(schema.episodes)
				.innerJoin(schema.seasons, eq(schema.seasons.id, schema.episodes.seasonId))
				.innerJoin(schema.metadata, eq(schema.metadata.id, schema.seasons.metadataId))
				.where(scopedWhere(filters, options));

		if ("afterId" in page) {
			const [anchor] = await scopedPage(eq(schema.episodes.id, page.afterId)).limit(1);
			if (!anchor) throw missingCursorRow();
			const after = sql`(${schema.seasons.seasonNumber}, ${schema.episodes.episodeNumber}, ${schema.episodes.id}) > (${anchor.seasonNumber}, ${anchor.episodeNumber}, ${page.afterId})`; // row-value tuple; both numbers are NOT NULL
			const [[countRow], fetched] = await Promise.all([countPage(), scopedPage(after).limit(page.limit + 1)]);

			return { rows: fetched.slice(0, page.limit), total: countRow?.total ?? 0, hasMore: fetched.length > page.limit };
		}

		const [[countRow = { total: 0 }], rows] = await Promise.all([countPage(), scopedPage().limit(page.limit).offset(page.offset)]);

		return { rows, total: countRow.total };
	},

	/** Projects and hydrates a page of series-scoped rows after the caller ordered and sliced them. */
	async projectEpisodePage<F extends string>(
		rows: readonly ScopedEpisodeOrderRow[],
		options: { fields?: FieldsConfig<F> | undefined; includeMediaFiles?: boolean | undefined },
	): Promise<Array<SelectFields<EpisodeWithRelations, F>>> {
		const pageEpisodes: EpisodeRow[] = rows.map(
			({ seasonNumber: _seasonNumber, metadataId: _metadataId, numberingMode: _numberingMode, ...episode }) => episode,
		);

		return await hydrateEpisodeRows(pageEpisodes, options.fields, options.includeMediaFiles);
	},

	/**
	 * Episodes of the given seasons, projected to the columns season sync
	 * reads: identity and its owner image, season, number and diffed fields.
	 * Sync is the only caller.
	 */
	async findBySeasonIds(seasonIds: readonly string[]) {
		return await mapChunked(unique(seasonIds), async (seasonIdChunk) => {
			// Shorthand keeps the projection explicit without one line per column; the
			// owner key and image travel with the sync task so the image step never re-reads them.
			const { id, stableKey, imageId, seasonId, episodeNumber, absoluteNumber, title, overview, airDate } = episodes.table;

			return await databaseFactory
				.getClient()
				.select({ id, stableKey, imageId, seasonId, episodeNumber, absoluteNumber, title, overview, airDate })
				.from(episodes.table)
				.where(inArray(episodes.table.seasonId, seasonIdChunk));
		});
	},

	/** An episode by its season and number. */
	async findBySeasonAndNumber(seasonId: string, episodeNumber: number, episodeType?: "regular" | "special") {
		return await getEpisodesRepository().findFirst({
			where: and(
				eq(episodes.table.seasonId, seasonId),
				eq(episodes.table.episodeNumber, episodeNumber),
				isNotNullish(episodeType) ? eq(episodes.table.episodeType, episodeType) : undefined,
			),
		});
	},

	/**
	 * Episode identity by its show, season and episode numbers — one joined
	 * statement replacing the season read plus the hydrated episode read when
	 * only the episode id is consumed.
	 */
	async findIdByMetadataSeasonAndNumber(
		metadataId: string,
		seasonNumber: number,
		episodeNumber: number,
		episodeType?: "regular" | "special",
		tx?: DatabaseTransaction,
	): Promise<{ id: string } | undefined> {
		const [row] = await databaseFactory
			.getClient({ tx })
			.select({ id: episodes.table.id })
			.from(episodes.table)
			.innerJoin(schema.seasons, eq(schema.seasons.id, episodes.table.seasonId))
			.where(
				and(
					eq(schema.seasons.metadataId, metadataId),
					eq(schema.seasons.seasonNumber, seasonNumber),
					eq(episodes.table.episodeNumber, episodeNumber),
					isNotNullish(episodeType) ? eq(episodes.table.episodeType, episodeType) : undefined,
				),
			)
			.limit(1);

		return row;
	},

	/** The show an episode belongs to, through its season. */
	async findMetadataIdOfEpisode(episodeId: string): Promise<string | undefined> {
		const [row] = await databaseFactory
			.getClient()
			.select({ metadataId: schema.seasons.metadataId })
			.from(episodes.table)
			.innerJoin(schema.seasons, eq(schema.seasons.id, episodes.table.seasonId))
			.where(eq(episodes.table.id, episodeId))
			.limit(1);

		return row?.metadataId;
	},

	/** Episodes of all seasons of a show projected for the metadata details view. */
	async findByMetadataIdProjected(metadataId: string) {
		return await preparedEpisodesProjectedByMetadata(databaseFactory.getClient()).execute({ metadataId });
	},

	/**
	 * Every episode of a show with its media files (LEFT JOIN keeps file-less
	 * episodes in the ordered list), ordered by season and episode number. Feeds
	 * the playback-view next-episode resolution with one query instead of a
	 * paginated service call per later season.
	 */
	async findEpisodesWithFilesByMetadataId(metadataId: string) {
		return await preparedEpisodesWithFilesByMetadata(databaseFactory.getClient()).execute({ metadataId });
	},

	async findOrCreateByIdentity({
		seasonId,
		episodeNumber,
		seasonStableKey,
		values,
		tx,
	}: {
		seasonId: string;
		episodeNumber: number;
		seasonStableKey?: string | null | undefined;
		values: Omit<typeof schema.episodes.$inferInsert, "stableKey"> & { stableKey?: string };
		tx?: DatabaseTransaction | undefined;
	}) {
		const episodeType = values.episodeType ?? "regular";
		const stableKey = createChildStableKey({
			namespace: "episode",
			parentNamespace: "season",
			parentId: seasonId,
			parentStableKey: seasonStableKey,
			suffix: `:${episodeType}:${episodeNumber}`,
		});

		return await upsertByStableKeyIdentity(episodes, {
			stableKey,
			values: { ...values, episodeType, stableKey },
			identityWhere: and(
				eq(episodes.table.seasonId, seasonId),
				eq(episodes.table.episodeType, episodeType),
				eq(episodes.table.episodeNumber, episodeNumber),
			),
			setWhere: or(
				sql`${episodes.table.seasonId} <> ${excludedColumn(episodes.table.seasonId)}`,
				sql`${episodes.table.episodeType} <> ${excludedColumn(episodes.table.episodeType)}`,
				sql`${episodes.table.episodeNumber} <> ${excludedColumn(episodes.table.episodeNumber)}`,
			),
			reconcileValues: { ...values, episodeType, stableKey },
			tx,
		});
	},

	async findMany<F extends string>(
		params: ProjectedSelectParams<F> & { includeMediaFiles?: boolean | undefined },
	): Promise<Array<SelectFields<EpisodeWithRelations, F>>> {
		const result = await loadEpisodes(params);

		return result.rows;
	},

	async findFirst<F extends string>({
		where,
		fields,
		tx,
	}: {
		where?: SQL | undefined;
		fields?: FieldsConfig<F> | undefined;
		tx?: DatabaseTransaction | undefined;
	}): Promise<SelectFields<EpisodeWithRelations, F> | undefined> {
		return await projectWithMediaFiles(await episodes.selectFirst({ where, tx }), { fields, tx });
	},

	/**
	 * Batch variant of `findByPrimaryId` (media files attached, same projection
	 * semantics) for callers that resolve many episodes at once — e.g. the
	 * sidecar batch save. Chunked by the shared bound-variable limit.
	 */
	async findRecordsByIds<F extends string>(params: {
		ids: readonly string[];
		fields?: FieldsConfig<F> | undefined;
	}): Promise<Array<SelectFields<EpisodeWithRelations, F>>> {
		const ids = unique(params.ids.filter(Boolean));
		if (ids.length === 0) return [];

		return await mapChunked(
			ids,
			async (idChunk) => await getEpisodesRepository().findMany({ where: inArray(episodes.table.id, idChunk), fields: params.fields }),
		);
	},

	async findByPrimaryId<F extends string>({
		primaryId,
		fields,
		tx,
		includeMediaFiles,
	}: PrimaryIdReadParams<F> & { includeMediaFiles?: boolean | undefined }): Promise<SelectFields<EpisodeWithRelations, F> | undefined> {
		const includePreferredMediaFile = includesField(fields, "preferredMediaFileId");
		// Default projection: row and media files ride one prepared statement. An
		// explicit relation projection keeps the per-relation read with its columns.
		if (
			includeMediaFiles !== false &&
			!fields?.relations.mediaFiles?.length &&
			(includesField(fields, "mediaFiles") || includePreferredMediaFile)
		) {
			const [row] = await preparedEpisodeWithMediaFiles(databaseFactory.getClient({ tx })).execute({ id: primaryId });
			if (!row) return undefined;

			const parsed = parseEpisodeWithMediaFiles(row);

			return applyFields<EpisodeWithRelations, F>(toEpisodeWithRelations(parsed, parsed.mediaFiles, includePreferredMediaFile), fields);
		}

		if (includeMediaFiles === false) {
			const [row] = await preparedEpisodeById(databaseFactory.getClient({ tx })).execute({ id: primaryId });

			return await projectWithMediaFiles(row, { fields, tx, includeMediaFiles });
		}

		return await projectWithMediaFiles(await episodes.selectFirstById({ primaryId, tx }), { fields, tx, includeMediaFiles });
	},

	/**
	 * Chunked CASE update for provider syncs: one statement per chunk assigns
	 * per-row values, and rows that omit a field keep their stored value. Replaces
	 * one autocommit UPDATE per changed episode.
	 */
	async updateManyFields(
		updates: ReadonlyArray<{
			id: string;
			values: Partial<Pick<typeof schema.episodes.$inferInsert, "title" | "overview" | "airDate" | "absoluteNumber">>;
		}>,
	): Promise<void> {
		await episodes.updateManyFields({
			columns: {
				title: episodes.table.title,
				overview: episodes.table.overview,
				airDate: episodes.table.airDate,
				absoluteNumber: episodes.table.absoluteNumber,
			},
			updates,
			touchUpdatedAt: true,
		});
	},
};

export const episodesRepository = defineRepository(episodes, overrides);

/** Methods dispatch through the singleton: the lint rule forbids referencing the const before its definition. */
function getEpisodesRepository() {
	return episodesRepository;
}

/**
 * Shared episodes page loader for `findMany` and the paged `findPage`. On a
 * cursor page (`pageLimit` set, `limit` carrying the lookahead row) the raw
 * rows are sliced to the page before media files load, so the lookahead
 * episode's files are never fetched or projected.
 */
async function loadEpisodes<F extends string>({
	fields,
	where,
	orderBy,
	limit,
	offset,
	tx,
	includeMediaFiles,
	pageLimit,
}: ProjectedSelectParams<F> & { includeMediaFiles?: boolean | undefined; pageLimit?: number | undefined }): Promise<
	FindManyPageResult<SelectFields<EpisodeWithRelations, F>>
> {
	const data = await selectManyWithFields(episodes, { fields, required: ["id"], where, orderBy, limit, offset, tx });
	const hasMore = pageLimit !== undefined && data.length > pageLimit;
	const pageData = pageLimit === undefined ? data : data.slice(0, pageLimit);
	const rows = await hydrateEpisodeRows(pageData, fields, includeMediaFiles, tx);

	return { rows, hasMore };
}

/** Serializes, attaches media files when the projection asks for them and applies the field mask. */
async function hydrateEpisodeRows<F extends string>(
	data: EpisodeRow[],
	fields: FieldsConfig<F> | undefined,
	includeMediaFiles: boolean | undefined,
	tx?: DatabaseTransaction,
): Promise<Array<SelectFields<EpisodeWithRelations, F>>> {
	if (!shouldLoadMediaFiles(fields, includeMediaFiles)) {
		return data.map((item) => applyFieldsToPartialRow<EpisodeWithRelations, F>(serializeRowDates(item), fields));
	}

	const includePreferredMediaFile = includesField(fields, "preferredMediaFileId");
	const rows = await findManyWithMediaFiles(data, {
		fields,
		relation: "episodeId",
		tx,
		requireMediaFiles: includePreferredMediaFile,
		requiredMediaFileFields: includePreferredMediaFile ? PREFERRED_MEDIA_FILE_FIELDS : undefined,
	});

	return rows.map((item) =>
		applyFields<EpisodeWithRelations, F>(toEpisodeWithRelations(item, item.mediaFiles, includePreferredMediaFile), fields),
	);
}

/** Media files resolve when the caller asked for them, the preferred file needs them, or no field mask narrowed them away. */
function shouldLoadMediaFiles<F extends string>(fields: FieldsConfig<F> | undefined, includeMediaFiles: boolean | undefined): boolean {
	if (includeMediaFiles === false) return false;
	if (!fields?.fields.length) return true;

	return includesField(fields, "mediaFiles") || includesField(fields, "preferredMediaFileId");
}

/** The `EpisodeWithRelations` row: wire media files plus the preferred file when the caller resolves it. */
function toEpisodeWithRelations(
	row: typeof schema.episodes.$inferSelect,
	mediaFiles: ReadonlyArray<typeof schema.mediaFiles.$inferSelect>,
	includePreferredMediaFile: boolean,
): EpisodeWithRelations {
	return {
		...serializeFullRowDates(row),
		mediaFiles: mediaFiles.map((file) => toWireMediaFile(file)),
		...(includePreferredMediaFile ? { preferredMediaFileId: selectPreferredMediaFile(mediaFiles)?.id ?? null } : {}),
	};
}

/** Single-row projection shared by the `where`- and primary-id reads: attaches media files, then applies `fields`. */
async function projectWithMediaFiles<F extends string>(
	data: typeof schema.episodes.$inferSelect | undefined,
	options: { fields?: FieldsConfig<F> | undefined; tx?: DatabaseTransaction | undefined; includeMediaFiles?: boolean | undefined },
): Promise<SelectFields<EpisodeWithRelations, F> | undefined> {
	if (!data) return undefined;

	if (!shouldLoadMediaFiles(options.fields, options.includeMediaFiles)) {
		return applyFieldsToPartialRow<EpisodeWithRelations, F>(serializeRowDates(data), options.fields);
	}

	const includePreferredMediaFile = includesField(options.fields, "preferredMediaFileId");
	const row = await findFirstWithMediaFiles(data, {
		fields: options.fields,
		relation: "episodeId",
		tx: options.tx,
		requireMediaFiles: includePreferredMediaFile,
		requiredMediaFileFields: includePreferredMediaFile ? PREFERRED_MEDIA_FILE_FIELDS : undefined,
	});
	if (!row) return undefined;

	return applyFields<EpisodeWithRelations, F>(toEpisodeWithRelations(row, row.mediaFiles, includePreferredMediaFile), options.fields);
}
