import type {
	CreateSubtitleRequest,
	PaginationQuery,
	SelectFields,
	SubtitleEntity,
	SubtitleFilters,
	SubtitleSorting,
	SubtitleType,
	UpdateSubtitleRequest,
} from "@reelvault/sdk/common";
import { and, asc, eq, gt, isNotNull, isNull, or, type SQL, sql } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import type { DefinedPage } from "@/integrations/drizzle-orm/query/pagination.utils";
import { anyOf, filterEquals, filterLike } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import type { QueryMap } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { createPreparedQuery } from "@/integrations/drizzle-orm/query/prepared-queries.utils";
import { type FindFirstReadParams, type PrimaryIdReadParams, selectByPrimaryId } from "@/integrations/drizzle-orm/query/primary-id.reader";
import { selectFirstWithFields } from "@/integrations/drizzle-orm/query/table-access/field-projection.utils";
import { findPageWithQueryMap } from "@/integrations/drizzle-orm/query/table-access/reads.reader";
import { defineRepository, defineTableAccess } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import { buildContentRatingPolicyFilter, type ContentRatingPolicyFilter } from "@/repositories/catalog/metadata-filters.utils";

const subtitles = defineTableAccess("subtitles", {
	primaryKeyColumn: "id",
});

/** The stored subtitle row including the probed flags added in 1.4.0, absent from the published entity. */
export type SubtitleEntityWithFlags = typeof schema.subtitles.$inferSelect;

type SubtitlesReadClient = ReturnType<typeof databaseFactory.getClient>;

/** Fixed-shape per-file read: prepared once per connection instead of rebuilt per request. */
const preparedSubtitlesByMediaFile = createPreparedQuery((client: SubtitlesReadClient) =>
	client
		.select()
		.from(subtitles.table)
		.where(eq(subtitles.table.mediaFileId, sql.placeholder("mediaFileId")))
		.prepare(),
);

/** The public subtitle filters plus the server-derived rating ceiling, which a client query can never set. */
type SubtitleListFilters = SubtitleFilters & { contentRatingPolicy?: ContentRatingPolicyFilter | undefined };

/**
 * File-backed subtitle paths as a set, optionally only those under `prefix`.
 * `substr` instead of LIKE: a path may contain `%` or `_`, which LIKE would
 * read as wildcards.
 */
async function findFilePathSet(prefix?: string): Promise<Set<string>> {
	let where: SQL | undefined = isNotNull(schema.subtitles.filePath);
	if (prefix !== undefined) {
		where = and(where, sql`substr(${schema.subtitles.filePath}, 1, ${prefix.length}) = ${prefix}`);
	}
	const rows = await databaseFactory.getClient().select({ filePath: schema.subtitles.filePath }).from(schema.subtitles).where(where);

	return new Set(rows.flatMap((row) => (row.filePath === null ? [] : [row.filePath])));
}

const subtitleQueryMap: QueryMap<SubtitleListFilters, SubtitleSorting> = {
	filters: {
		// A subtitle is listed only when its media file's title passes the viewer's rating ceiling.
		contentRatingPolicy: (value: ContentRatingPolicyFilter) =>
			sql`${schema.subtitles.mediaFileId} IN (SELECT ${schema.mediaFiles.id} FROM ${schema.mediaFiles} WHERE ${schema.mediaFiles.metadataId} IN (SELECT ${schema.metadata.id} FROM ${schema.metadata} WHERE ${buildContentRatingPolicyFilter(value)}))`,
		// Text search: one term matched against the label, the language and the media file id.
		q: (value: string) =>
			anyOf(
				filterLike(schema.subtitles.label, value),
				filterLike(schema.subtitles.language, value),
				filterLike(schema.subtitles.mediaFileId, value),
			),
		mediaFileId: (value: string) => filterEquals(schema.subtitles.mediaFileId, value),
		language: (value: string) => filterLike(schema.subtitles.language, value),
		label: (value: string) => filterLike(schema.subtitles.label, value),
		format: (value: string) => filterLike(schema.subtitles.format, value),
		type: (value: string) => filterLike(schema.subtitles.type, value),
		streamIndex: (value: number) => filterEquals(schema.subtitles.streamIndex, value),
		isDefault: (value: boolean) => filterEquals(schema.subtitles.isDefault, value),
		isForced: (value: boolean) => filterEquals(schema.subtitles.isForced, value),
	},
	orderBy: {
		language: schema.subtitles.language,
		label: schema.subtitles.label,
		format: schema.subtitles.format,
		type: schema.subtitles.type,
		streamIndex: schema.subtitles.streamIndex,
		isDefault: schema.subtitles.isDefault,
		isForced: schema.subtitles.isForced,
		createdAt: schema.subtitles.createdAt,
		updatedAt: schema.subtitles.updatedAt,
	},
	defaults: { sortBy: "createdAt", sortOrder: "asc" },
};

/**
 * Resume point of the pre-extraction candidate walk: the last row a pass
 * scanned. The pass owns it; the repository only turns it into a predicate.
 */
interface EmbeddedCandidateKey {
	mediaFileId: string;
	streamIndex: number | null;
	id: string;
}

/**
 * Keyset predicate matching the ORDER BY of {@link findEmbeddedCandidates}.
 * `stream_index` is nullable in the schema (the embedded source check keeps it
 * set, so this is defensive) and SQLite sorts NULL first; coalescing both
 * sides to -1 keeps the comparison null-safe, and every real stream index is
 * non-negative so the order is unchanged.
 */
function afterEmbeddedCandidate(after: EmbeddedCandidateKey): SQL | undefined {
	const streamKey = sql<number>`coalesce(${subtitles.table.streamIndex}, -1)`;
	const streamIndex = after.streamIndex ?? -1;

	return or(
		gt(subtitles.table.mediaFileId, after.mediaFileId),
		and(eq(subtitles.table.mediaFileId, after.mediaFileId), gt(streamKey, streamIndex)),
		and(eq(subtitles.table.mediaFileId, after.mediaFileId), eq(streamKey, streamIndex), gt(subtitles.table.id, after.id)),
	);
}

const overrides = {
	async findPage(query?: PaginationQuery & SubtitleListFilters & SubtitleSorting): Promise<DefinedPage<SubtitleEntity>> {
		const page = await findPageWithQueryMap({
			access: subtitles,
			queryMap: subtitleQueryMap,
			query,
			findMany: (params) => subtitles.findMany(params),
		});

		return {
			...page,
			data: page.data.map((row) => ({
				...row,
				createdAt: row.createdAt.toISOString(),
				updatedAt: row.updatedAt.toISOString(),
			})),
		};
	},

	async findByMediaFileId(mediaFileId: string, tx?: DatabaseTransaction) {
		return await preparedSubtitlesByMediaFile(databaseFactory.getClient({ tx })).execute({ mediaFileId });
	},

	/**
	 * Text-embedded tracks for the bounded post-scan pre-extraction pass, with
	 * the media file path joined in so the pass needs no lookup per candidate.
	 * The left join keeps a candidate whose media file is gone (path null), so
	 * the pass still counts and skips it as before. `after` is the last row the
	 * previous pass scanned: the keyset predicate mirrors the order below, so a
	 * later pass resumes exactly after it instead of re-walking the prefix it
	 * already warmed. The plan is a scan of `subtitles` with a LIMIT stop
	 * (measured 0.1–1 ms on the 28,765-row catalog), so a new index would add
	 * write cost without gain.
	 */
	async findEmbeddedCandidates(limit: number, after?: EmbeddedCandidateKey) {
		return await databaseFactory
			.getClient()
			.select({
				id: subtitles.table.id,
				mediaFileId: subtitles.table.mediaFileId,
				streamIndex: subtitles.table.streamIndex,
				format: subtitles.table.format,
				mediaFilePath: schema.mediaFiles.filePath,
			})
			.from(subtitles.table)
			.leftJoin(schema.mediaFiles, eq(schema.mediaFiles.id, subtitles.table.mediaFileId))
			.where(and(eq(subtitles.table.type, "embedded"), after ? afterEmbeddedCandidate(after) : undefined))
			.orderBy(asc(subtitles.table.mediaFileId), asc(subtitles.table.streamIndex), asc(subtitles.table.id))
			.limit(limit);
	},

	/** File-backed subtitle paths, so a sidecar with a subtitle row is never reported as an orphan. */
	async findAllFilePaths(): Promise<Set<string>> {
		return await findFilePathSet();
	},

	/**
	 * File-backed subtitle paths under one root. A sweep of that root's artifacts must tell
	 * its files from live rows, but loading every path of the table costs memory that grows
	 * with the whole subtitle library. `substr` instead of LIKE: a path may contain `%` or
	 * `_`, which LIKE would read as wildcards.
	 */
	async findFilePathsUnder(prefix: string): Promise<Set<string>> {
		return await findFilePathSet(prefix);
	},

	async createAndRead(body: CreateSubtitleRequest, type: SubtitleType) {
		const { sourcePath, ...values } = body;
		const subtitle = await databaseFactory.transaction(
			async (tx) =>
				await getSubtitlesRepository().findOrCreateForMediaFile({
					mediaFileId: body.mediaFileId,
					streamIndex: body.streamIndex,
					filePath: sourcePath,
					values: { ...values, type, filePath: sourcePath },
					tx,
				}),
		);

		return subtitle;
	},

	async updateAndRead(id: string, body: UpdateSubtitleRequest) {
		const { sourcePath, ...values } = body;
		const updateValues = sourcePath === undefined ? values : { ...values, filePath: sourcePath };

		return await subtitles.updateAndReturn({ primaryId: id, values: updateValues });
	},

	async deleteAndReturn(id: string) {
		return await subtitles.deleteAndReturn({ primaryId: id });
	},

	async findFirst<F extends string>(params: FindFirstReadParams<F>): Promise<SelectFields<SubtitleEntityWithFlags, F> | undefined> {
		return await selectFirstWithFields(subtitles, params);
	},

	async findByPrimaryId<F extends string>(params: PrimaryIdReadParams<F>): Promise<SelectFields<SubtitleEntityWithFlags, F> | undefined> {
		return await selectByPrimaryId(subtitles, (readParams) => getSubtitlesRepository().findFirst(readParams), params);
	},

	async findOrCreateForMediaFile({
		mediaFileId,
		streamIndex,
		filePath,
		values,
		tx,
	}: {
		mediaFileId: string;
		streamIndex?: number | undefined;
		filePath?: string | undefined;
		values: typeof schema.subtitles.$inferInsert;
		tx?: DatabaseTransaction | undefined;
	}) {
		let sourceCondition: SQL | undefined;
		if (streamIndex !== undefined) {
			sourceCondition = eq(subtitles.table.streamIndex, streamIndex);
		} else if (filePath === undefined) {
			sourceCondition = isNull(subtitles.table.filePath);
		} else {
			sourceCondition = eq(subtitles.table.filePath, filePath);
		}

		return await getSubtitlesRepository()
			.findOrCreate({
				where: and(eq(subtitles.table.mediaFileId, mediaFileId), sourceCondition),
				values,
				tx,
			})
			.then(async (subtitle) => {
				if (subtitle || values.type === "embedded") return subtitle;

				// External rows are uniquely keyed by (mediaFileId, language, type); a
				// second file for the same language loses the insert and the source-based
				// fallback above misses. Re-read by the real identity.
				return await getSubtitlesRepository().findFirst({
					where: and(
						eq(subtitles.table.mediaFileId, mediaFileId),
						eq(subtitles.table.language, values.language),
						eq(subtitles.table.type, "external"),
					),
					tx,
				});
			});
	},

	async findExternalByMediaFileAndLanguage({
		mediaFileId,
		language,
		tx,
	}: {
		mediaFileId: string;
		language: string;
		tx?: DatabaseTransaction | undefined;
	}) {
		return await getSubtitlesRepository().findFirst({
			where: and(
				eq(subtitles.table.mediaFileId, mediaFileId),
				eq(subtitles.table.language, language),
				eq(subtitles.table.type, "external"),
			),
			tx,
		});
	},

	/** Existing external-subtitle languages of one media file (batch probe for sidecar imports). */
	async findExternalLanguagesByMediaFile(mediaFileId: string, tx?: DatabaseTransaction): Promise<Set<string>> {
		const rows = await getSubtitlesRepository().selectMany({
			where: and(eq(subtitles.table.mediaFileId, mediaFileId), eq(subtitles.table.type, "external")),
			tx,
		});

		return new Set(rows.map((row) => row.language));
	},
};

export const subtitlesRepository = defineRepository(subtitles, overrides);

/** Methods dispatch through the singleton: the lint rule forbids referencing the const before its definition. */
function getSubtitlesRepository() {
	return subtitlesRepository;
}
