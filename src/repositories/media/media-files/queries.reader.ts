import { resolve } from "node:path";
import type { FieldsConfig, MediaFileWithRelation, SelectFields } from "@reelvault/sdk/common";
import { and, asc, eq, gt, gte, inArray, isNull, lt, type SQL } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { collectKeysetPages } from "@/integrations/drizzle-orm/query/keyset/keyset-pages.utils";
import { applyFields, includesField } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import type { PrimaryIdReadParams } from "@/integrations/drizzle-orm/query/primary-id.reader";
import { mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { selectManyWithFields } from "@/integrations/drizzle-orm/query/table-access/field-projection.utils";
import { definePagedFind } from "@/integrations/drizzle-orm/query/table-access/reads.reader";
import type { ProjectedSelectParams } from "@/integrations/drizzle-orm/query/table-access/table-access.types";
import { findCleanupDataForMediaFileIds } from "@/integrations/drizzle-orm/utils/media-cleanup.reader";
import { buildRelationProjection } from "@/integrations/drizzle-orm/utils/media-file-projection.builder";
import {
	AUDIT_ROW_PAGE_SIZE,
	assembleRelations,
	audioStreamColumns,
	canUseRelationBundle,
	isFieldRequested,
	type LoadedMediaFileRelations,
	libraryColumns,
	type MediaRelationClient,
	mediaFileQueryMap,
	mediaFiles,
	parseMediaFileRelations,
	parseMediaFileWithRelations,
	preparedAudioStreamCounts,
	preparedAudioStreams,
	preparedLibraries,
	preparedMediaFileRelations,
	preparedMediaFileWithRelations,
	preparedSubtitleCounts,
	preparedSubtitles,
	preparedVideoStreams,
	type StreamCountRow,
	subtitleColumns,
	videoStreamColumns,
} from "@/repositories/media/media-files.utils";
import { defineFindByIdForRead } from "@/repositories/shared/find-by-id-for-read.utils";
import { unique } from "@/utils/array/array.utils";
import { normalizePath } from "@/utils/filesystem/path.utils";

export const findPage = definePagedFind({
	access: mediaFiles,
	queryMap: mediaFileQueryMap,
	findMany: (params) => findMany(params),
});

export const findByIdForRead = defineFindByIdForRead<MediaFileWithRelation>((params) => findByPrimaryId(params));

export async function findIdByFilePath(filePath: string, tx?: DatabaseTransaction): Promise<{ id: string } | undefined> {
	const [row] = await databaseFactory
		.getClient({ tx })
		.select({ id: schema.mediaFiles.id })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.filePath, filePath))
		.limit(1);

	return row;
}

/** Lightweight connectivity probe for the health endpoint. */
export async function ping(): Promise<void> {
	// Liveness probe: one narrow indexed row instead of a full SELECT * LIMIT 1.
	await databaseFactory.getClient().select({ id: mediaFiles.primaryKeyColumn }).from(schema.mediaFiles).limit(1);
}

export async function findMany<F extends string>({
	fields,
	where,
	orderBy,
	limit,
	offset,
	tx,
}: ProjectedSelectParams<F>): Promise<Array<SelectFields<MediaFileWithRelation, F>>> {
	// Field-projected root rows skip the widest columns (filePath, formatName,
	// …) right in SQL; id+libraryId are required so loadRelations can anchor.
	const projectionParams = { fields, required: ["id", "libraryId"], where, orderBy, limit, offset, tx };
	let data: Awaited<ReturnType<typeof mediaFiles.selectMany>>;
	if (fields?.fields.length) {
		data = await selectManyWithFields(mediaFiles, projectionParams);
	} else {
		data = await mediaFiles.selectMany({ where, orderBy, limit, offset, tx });
	}
	const related = await loadRelations(data, tx, fields);

	const results: Array<SelectFields<MediaFileWithRelation, F>> = [];
	for (const item of data) {
		const rel = related.get(item.id);
		if (!rel) continue;

		results.push(applyFields<MediaFileWithRelation, F>({ ...item, ...rel }, fields));
	}

	return results;
}

/** All flat media-file rows of a title, zero relation queries. findMany
 * without fields loads video/audio streams + subtitles + library per batch —
 * composite views shipping only root rows must use this. */
export async function findRootsByMetadataId(metadataId: string): Promise<Array<typeof schema.mediaFiles.$inferSelect>> {
	return await mediaFiles.selectMany({ where: eq(schema.mediaFiles.metadataId, metadataId) });
}

/**
 * Streams the two columns a filesystem sweep needs (path and owning library)
 * page-by-page, so a report never materializes the whole media table at once.
 */
export async function scanAllStoragePaths(
	onPage: (rows: Array<{ filePath: string; libraryId: string }>) => Promise<void> | void,
): Promise<number> {
	return await collectKeysetPages({
		pageSize: AUDIT_ROW_PAGE_SIZE,
		fetchPage: (cursor) =>
			databaseFactory
				.getClient()
				.select({ id: schema.mediaFiles.id, filePath: schema.mediaFiles.filePath, libraryId: schema.mediaFiles.libraryId })
				.from(schema.mediaFiles)
				.where(cursor ? gt(schema.mediaFiles.id, cursor) : undefined)
				.orderBy(asc(schema.mediaFiles.id))
				.limit(AUDIT_ROW_PAGE_SIZE),
		onPage,
	});
}

/** Streams media-file identities page-by-page to `onPage`, returning the total. */
export async function scanAllIdentities(
	onPage: (rows: Array<{ id: string; metadataId: string }>) => Promise<void> | void,
): Promise<number> {
	return await collectKeysetPages({
		pageSize: AUDIT_ROW_PAGE_SIZE,
		fetchPage: (cursor) =>
			databaseFactory
				.getClient()
				.select({ id: schema.mediaFiles.id, metadataId: schema.mediaFiles.metadataId })
				.from(schema.mediaFiles)
				.where(cursor ? gt(schema.mediaFiles.id, cursor) : undefined)
				.orderBy(asc(schema.mediaFiles.id))
				.limit(AUDIT_ROW_PAGE_SIZE),
		onPage,
	});
}

export async function findIdentity(id: string, tx?: DatabaseTransaction): Promise<{ id: string; metadataId: string } | undefined> {
	const [row] = await databaseFactory
		.getClient({ tx })
		.select({ id: schema.mediaFiles.id, metadataId: schema.mediaFiles.metadataId })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.id, id))
		.limit(1);

	return row;
}

/**
 * Identity of a media file whose library still exists, in one narrow statement.
 * The library join is the existence probe the hydrating read performs through
 * `loadRelations`: a file whose library is gone reads as absent, exactly as a
 * DTO read drops it, without paying for the full row or a second query.
 */
export async function findIdentityWithLibrary(
	id: string,
	tx?: DatabaseTransaction,
): Promise<{ id: string; metadataId: string } | undefined> {
	const [row] = await databaseFactory
		.getClient({ tx })
		.select({ id: schema.mediaFiles.id, metadataId: schema.mediaFiles.metadataId })
		.from(schema.mediaFiles)
		.innerJoin(schema.libraries, eq(schema.mediaFiles.libraryId, schema.libraries.id))
		.where(eq(schema.mediaFiles.id, id))
		.limit(1);

	return row;
}

export interface MediaFileDownloadSource {
	readonly id: string;
	readonly metadataId: string;
	readonly episodeId: string | null;
	readonly filePath: string;
	readonly duration: number | null;
	readonly fileName: string;
	readonly size: number | null;
	readonly sourceMtimeMs: number | null;
}

/**
 * The flat source fields a download reads — title and episode ids, path, duration, name, size and the
 * stored source mtime — in one narrow statement. The title/episode ids ride along so preparing a
 * download needs no second source read for its same-source dedupe or its returned title id. The
 * library join keeps the hydrating read's contract: a file whose library is gone reads as absent, so
 * a download against it fails as a missing source instead of transcoding it.
 */
export async function findDownloadSourceById(id: string, tx?: DatabaseTransaction): Promise<MediaFileDownloadSource | undefined> {
	const [row] = await databaseFactory
		.getClient({ tx })
		.select({
			id: schema.mediaFiles.id,
			metadataId: schema.mediaFiles.metadataId,
			episodeId: schema.mediaFiles.episodeId,
			filePath: schema.mediaFiles.filePath,
			duration: schema.mediaFiles.duration,
			fileName: schema.mediaFiles.fileName,
			size: schema.mediaFiles.size,
			sourceMtimeMs: schema.mediaFiles.sourceMtimeMs,
		})
		.from(schema.mediaFiles)
		.innerJoin(schema.libraries, eq(schema.mediaFiles.libraryId, schema.libraries.id))
		.where(eq(schema.mediaFiles.id, id))
		.limit(1);

	return row;
}

/** Batched findIdentity — a scan enqueueing refreshes for N changed files
 * used to run one single-row SELECT per file at bounded concurrency. */
export async function findIdentitiesByIds(
	ids: readonly string[],
	tx?: DatabaseTransaction,
): Promise<Array<{ id: string; metadataId: string }>> {
	if (ids.length === 0) return [];

	return await mapChunked(ids, (chunkIds) =>
		databaseFactory
			.getClient({ tx })
			.select({ id: schema.mediaFiles.id, metadataId: schema.mediaFiles.metadataId })
			.from(schema.mediaFiles)
			.where(inArray(schema.mediaFiles.id, chunkIds)),
	);
}

export interface MediaFilePathInfo {
	readonly filePath: string;
	readonly libraryId: string;
	readonly episodeId: string | null;
	readonly size: number | null;
	readonly sourceMtimeMs: number | null;
}

/** Source identity for bulk derivative work — one chunked read, not a row read per file. */
export async function findPathsByIds(ids: readonly string[]): Promise<Map<string, MediaFilePathInfo>> {
	if (ids.length === 0) return new Map();

	const rows = await mapChunked(ids, (chunkIds) =>
		databaseFactory
			.getClient()
			.select({
				id: schema.mediaFiles.id,
				filePath: schema.mediaFiles.filePath,
				libraryId: schema.mediaFiles.libraryId,
				episodeId: schema.mediaFiles.episodeId,
				size: schema.mediaFiles.size,
				sourceMtimeMs: schema.mediaFiles.sourceMtimeMs,
			})
			.from(schema.mediaFiles)
			.where(inArray(schema.mediaFiles.id, chunkIds)),
	);

	return new Map(
		rows.map((row) => [
			row.id,
			{ filePath: row.filePath, libraryId: row.libraryId, episodeId: row.episodeId, size: row.size, sourceMtimeMs: row.sourceMtimeMs },
		]),
	);
}

/** Which of the ids exist as media files — one read for bulk prechecks (chunked like every id list). */
export async function findExistingIds(ids: readonly string[]): Promise<Set<string>> {
	return await mediaFiles.findExistingIds(ids);
}

/**
 * Whether any media file row still lives in the directory. A sidecar cache
 * belongs to the folder, not to one video, so it may only go once the folder is
 * empty of media rows. The range is the `directory/` prefix: every such path
 * sorts after `directory/` and before `directory0`, and the range is served by
 * `media_files_file_path_idx`.
 */
export async function hasMediaFileInDirectory(directory: string): Promise<boolean> {
	const base = normalizePath(resolve(directory));
	const [row] = await databaseFactory
		.getClient()
		.select({ id: schema.mediaFiles.id })
		.from(schema.mediaFiles)
		.where(and(gte(schema.mediaFiles.filePath, `${base}/`), lt(schema.mediaFiles.filePath, `${base}0`)))
		.limit(1);

	return row !== undefined;
}

/** Source sizes of the given files, for size-aware planning before a download is queued. */
export async function findSizesByIds(ids: readonly string[]): Promise<Map<string, number>> {
	const rows = await mapChunked(ids, (chunkIds) =>
		databaseFactory
			.getClient()
			.select({ id: schema.mediaFiles.id, size: schema.mediaFiles.size })
			.from(schema.mediaFiles)
			.where(inArray(schema.mediaFiles.id, chunkIds)),
	);

	return new Map(rows.map((row) => [row.id, row.size ?? 0]));
}

export async function findByPrimaryId<F extends string>({
	primaryId,
	fields,
	tx,
}: PrimaryIdReadParams<F>): Promise<SelectFields<MediaFileWithRelation, F> | undefined> {
	// Single-row bundle: the row and its relations in one statement, so the
	// default read costs one query instead of row read + relation read.
	if (canUseRelationBundle(fields)) {
		const [row] = await preparedMediaFileWithRelations(databaseFactory.getClient({ tx })).execute({ id: primaryId });
		const merged = row ? parseMediaFileWithRelations(row) : undefined;
		if (!merged) return undefined;

		return applyFields<MediaFileWithRelation, F>(merged, fields);
	}

	const media = await mediaFiles.selectFirstById({ primaryId, tx });
	if (!media) return undefined;

	return await applyRelations(media, fields, tx);
}

/** The row with its relation bundle applied, projected to the requested fields. */
async function applyRelations<F extends string>(
	media: typeof schema.mediaFiles.$inferSelect,
	fields: FieldsConfig<F> | undefined,
	tx: DatabaseTransaction | undefined,
): Promise<SelectFields<MediaFileWithRelation, F> | undefined> {
	const relations = (await loadRelations([media], tx, fields)).get(media.id);
	if (!relations) return undefined;

	return applyFields<MediaFileWithRelation, F>({ ...media, ...relations }, fields);
}

export async function findByFilePath<F extends string>({
	filePath,
	fields,
	tx,
}: {
	filePath: string;
	fields?: FieldsConfig<F> | undefined;
	tx?: DatabaseTransaction | undefined;
}): Promise<SelectFields<MediaFileWithRelation, F> | undefined> {
	return await findOneHydrated(eq(schema.mediaFiles.filePath, filePath), fields, tx);
}

export interface MediaFileAdoptionSource {
	readonly id: string;
	readonly filePath: string;
	readonly size: number | null;
	readonly sourceMtimeMs: number | null;
}

/**
 * The flat source fields download adoption reads, for many paths in chunked
 * narrow statements instead of one hydrated read per path. The library join
 * keeps the hydrating read's contract (a file whose library is gone reads as
 * absent), and the first row per path wins — a multi-episode file owns one
 * row per episode at the same path, and the single-row read returned the
 * first of them.
 */
export async function findByFilePaths(filePaths: readonly string[]): Promise<Map<string, MediaFileAdoptionSource>> {
	if (filePaths.length === 0) return new Map();

	const rows = await mapChunked(filePaths, (chunkPaths) =>
		databaseFactory
			.getClient()
			.select({
				id: schema.mediaFiles.id,
				filePath: schema.mediaFiles.filePath,
				size: schema.mediaFiles.size,
				sourceMtimeMs: schema.mediaFiles.sourceMtimeMs,
			})
			.from(schema.mediaFiles)
			.innerJoin(schema.libraries, eq(schema.mediaFiles.libraryId, schema.libraries.id))
			.where(inArray(schema.mediaFiles.filePath, chunkPaths)),
	);

	const byPath = new Map<string, MediaFileAdoptionSource>();
	for (const row of rows) {
		if (!byPath.has(row.filePath)) byPath.set(row.filePath, row);
	}

	return byPath;
}

/** Shared single-row read: flat row + relation bundle + field selection. */
async function findOneHydrated<F extends string>(
	where: SQL,
	fields?: FieldsConfig<F>,
	tx?: DatabaseTransaction,
): Promise<SelectFields<MediaFileWithRelation, F> | undefined> {
	const media = await mediaFiles.selectFirst({ where, tx });

	if (!media) return undefined;

	return await applyRelations(media, fields, tx);
}

/** Keyset page of file stats — the scanner diffs the library page-by-page instead of loading every row. */
export async function findStatsByLibraryIdPage(
	libraryId: string,
	afterId: string | undefined,
	limit: number,
	tx?: DatabaseTransaction,
): Promise<
	Array<{
		id: string;
		filePath: string;
		size: number | null;
		sourceMtimeMs: number | null;
	}>
> {
	return await databaseFactory
		.getClient({ tx })
		.select({
			id: schema.mediaFiles.id,
			filePath: schema.mediaFiles.filePath,
			size: schema.mediaFiles.size,
			sourceMtimeMs: schema.mediaFiles.sourceMtimeMs,
		})
		.from(schema.mediaFiles)
		.where(and(eq(schema.mediaFiles.libraryId, libraryId), afterId ? gt(schema.mediaFiles.id, afterId) : undefined))
		.orderBy(asc(schema.mediaFiles.id))
		.limit(limit);
}

export async function findByLibraryAndPaths({
	libraryId,
	filePaths,
	tx,
}: {
	libraryId: string;
	filePaths: string[];
	tx?: DatabaseTransaction;
}) {
	if (filePaths.length === 0) return [];

	return await mapChunked(filePaths, (pathChunk) =>
		mediaFiles.selectMany({
			where: and(eq(schema.mediaFiles.libraryId, libraryId), inArray(schema.mediaFiles.filePath, pathChunk)),
			tx,
		}),
	);
}

export async function findCleanupDataByMediaFileIds(mediaFileIds: readonly string[], tx?: DatabaseTransaction) {
	return await findCleanupDataForMediaFileIds(mediaFileIds, tx);
}

export async function findCleanupData(mediaFileId: string, tx?: DatabaseTransaction) {
	return await findCleanupDataForMediaFileIds([mediaFileId], tx);
}

/** The per-relation projections the field config asks for. */
function relationProjections<F extends string>(fields?: FieldsConfig<F>) {
	let videoProjection: typeof videoStreamColumns | undefined;
	if (fields?.relations.videoStreams?.length) {
		videoProjection = buildRelationProjection(fields.relations.videoStreams, videoStreamColumns, ["mediaFileId"]);
	}
	let audioProjection: typeof audioStreamColumns | undefined;
	if (fields?.relations.audioStreams?.length) {
		audioProjection = buildRelationProjection(fields.relations.audioStreams, audioStreamColumns, ["mediaFileId"]);
	}
	let libraryProjection: typeof libraryColumns | undefined;
	if (fields?.relations.library?.length) {
		libraryProjection = buildRelationProjection(fields.relations.library, libraryColumns, ["id"]);
	}
	let subtitleProjection: typeof subtitleColumns | undefined;
	if (fields?.relations.subtitles?.length) {
		subtitleProjection = buildRelationProjection(fields.relations.subtitles, subtitleColumns, ["mediaFileId"]);
	}

	return { videoProjection, audioProjection, libraryProjection, subtitleProjection };
}

/** Local videos are movies in the SDK media-file contract. */
function toSdkLibraryRelation<T extends { id: string; type?: string }>(library: T): Omit<T, "type"> & { type: "movies" | "tv_shows" } {
	return { ...library, type: library.type === "tv_shows" ? "tv_shows" : "movies" };
}

/**
 * Loads video/audio streams and the parent library for a set of media files.
 *
 * Takes the already-fetched media file rows (not just their IDs) so it can read `libraryId`
 * directly off them — previously this ran a second `SELECT * FROM media_files WHERE id IN (...)`
 * purely to recover `libraryId`, duplicating a query the caller had already made.
 */
async function loadRelations<F extends string>(
	mediaFileRows: Array<{ id: string; libraryId: string }>,
	tx: DatabaseTransaction | undefined,
	fields?: FieldsConfig<F>,
): Promise<Map<string, LoadedMediaFileRelations>> {
	if (mediaFileRows.length === 0) return new Map();

	const mediaFileIds = mediaFileRows.map((mediaFile) => mediaFile.id);
	const client = databaseFactory.getClient({ tx });
	const { videoProjection, audioProjection, libraryProjection, subtitleProjection } = relationProjections(fields);
	// Single-row bundle: one statement replaces the four batched reads when the
	// anchor is a single file and every relation is on the default projection.
	const onlyRow = mediaFileRows.length === 1 ? mediaFileRows[0] : undefined;
	if (onlyRow && canUseRelationBundle(fields)) {
		const [row] = await preparedMediaFileRelations(client).execute({ id: onlyRow.id });
		const relations = row ? parseMediaFileRelations(onlyRow, row) : undefined;

		return relations ? new Map([[onlyRow.id, relations]]) : new Map();
	}

	// The relation bundle must be complete for every row (see LoadedMediaFileRelations):
	// callers omit rows whose relations did not load, so `library` has to be fetched
	// even when the field projection excludes it. Skipping it here made every
	// projected read (e.g. mediaFileFields without `library`) return "not found".
	const libraryIds = unique(mediaFileRows, (mediaFile) => mediaFile.libraryId);
	const mediaFileIdsJson = JSON.stringify(mediaFileIds);
	const libraryIdsJson = JSON.stringify(libraryIds);

	let videoStreamsQuery: PromiseLike<Array<typeof schema.mediaFileVideoStreams.$inferSelect>>;
	if (videoProjection) {
		videoStreamsQuery = client
			.select(videoProjection)
			.from(schema.mediaFileVideoStreams)
			.where(inArray(schema.mediaFileVideoStreams.mediaFileId, mediaFileIds));
	} else if (includesField(fields, "videoStreams")) {
		videoStreamsQuery = preparedVideoStreams(client).execute({ ids: mediaFileIdsJson });
	} else {
		videoStreamsQuery = Promise.resolve([]);
	}

	let audioStreamsQuery: PromiseLike<Array<typeof schema.mediaFileAudioStreams.$inferSelect>>;
	if (audioProjection) {
		audioStreamsQuery = client
			.select(audioProjection)
			.from(schema.mediaFileAudioStreams)
			.where(inArray(schema.mediaFileAudioStreams.mediaFileId, mediaFileIds));
	} else if (includesField(fields, "audioStreams")) {
		audioStreamsQuery = preparedAudioStreams(client).execute({ ids: mediaFileIdsJson });
	} else {
		audioStreamsQuery = Promise.resolve([]);
	}

	// The SDK media-file contract predates local videos: expose them as movies
	// there, while the library endpoints keep reporting the real type.
	let librariesQuery: PromiseLike<Array<MediaFileWithRelation["library"]>>;
	if (libraryProjection) {
		librariesQuery = (async () => {
			const rows = await client.select(libraryProjection).from(schema.libraries).where(inArray(schema.libraries.id, libraryIds));

			return rows.map((row) => toSdkLibraryRelation(row));
		})();
	} else if (libraryIds.length > 0) {
		librariesQuery = (async () => {
			const rows = await preparedLibraries(client).execute({ ids: libraryIdsJson });

			return rows.map((row) => toSdkLibraryRelation(row));
		})();
	} else {
		librariesQuery = Promise.resolve([]);
	}

	let subtitlesQuery: PromiseLike<Array<typeof schema.subtitles.$inferSelect>>;
	if (subtitleProjection) {
		subtitlesQuery = client.select(subtitleProjection).from(schema.subtitles).where(inArray(schema.subtitles.mediaFileId, mediaFileIds));
	} else if (includesField(fields, "subtitles")) {
		subtitlesQuery = preparedSubtitles(client).execute({ ids: mediaFileIdsJson });
	} else {
		subtitlesQuery = Promise.resolve([]);
	}

	const videoStreams = await videoStreamsQuery;
	const audioStreams = await audioStreamsQuery;
	const subtitles = await subtitlesQuery;
	const libraries = await librariesQuery;

	const { audioCounts, subtitleCounts } = await loadStreamCounts(client, mediaFileIdsJson, fields);

	return assembleRelations(mediaFileRows, { videoStreams, audioStreams, subtitles, libraries, audioCounts, subtitleCounts });
}

/**
 * Grouped counts over the same id list — loading the stream rows instead would
 * hydrate and serialize every track just to show a total. Never run when the
 * field projection did not ask for that count.
 */
async function loadStreamCounts<F extends string>(
	client: MediaRelationClient,
	ids: string,
	fields: FieldsConfig<F> | undefined,
): Promise<{ audioCounts: StreamCountRow[] | undefined; subtitleCounts: StreamCountRow[] | undefined }> {
	let audioCounts: StreamCountRow[] | undefined;
	let subtitleCounts: StreamCountRow[] | undefined;
	if (isFieldRequested(fields, "audioStreamCount")) {
		audioCounts = await preparedAudioStreamCounts(client).execute({ ids });
	}
	if (isFieldRequested(fields, "subtitleCount")) {
		subtitleCounts = await preparedSubtitleCounts(client).execute({ ids });
	}

	return { audioCounts, subtitleCounts };
}

/**
 * Find media files whose `libraryId` references a non-existent library.
 * Returns IDs in batches to avoid unbounded memory.
 */
export async function findOrphanedMediaFileIds(batchSize = 500, tx?: DatabaseTransaction): Promise<string[]> {
	const client = databaseFactory.getClient({ tx });
	const orphanedIds: string[] = [];
	await collectKeysetPages({
		pageSize: batchSize,
		fetchPage: (cursor) =>
			client
				.select({ id: schema.mediaFiles.id })
				.from(schema.mediaFiles)
				.leftJoin(schema.libraries, eq(schema.mediaFiles.libraryId, schema.libraries.id))
				.where(cursor ? and(isNull(schema.libraries.id), gt(schema.mediaFiles.id, cursor)) : isNull(schema.libraries.id))
				.orderBy(asc(schema.mediaFiles.id))
				.limit(batchSize),
		onPage: (batch) => {
			for (const row of batch) orphanedIds.push(row.id);
		},
	});

	return orphanedIds;
}

/** Media file ids of the given titles; a title's delete is held back while a stream plays one of these files. */
export async function findIdsByMetadataIds(metadataIds: readonly string[]): Promise<string[]> {
	if (metadataIds.length === 0) return [];

	const rows = await mapChunked([...metadataIds], (idChunk) =>
		databaseFactory
			.getClient()
			.select({ id: schema.mediaFiles.id })
			.from(schema.mediaFiles)
			.where(inArray(schema.mediaFiles.metadataId, idChunk)),
	);

	return rows.map((row) => row.id);
}
