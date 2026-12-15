import { resolve } from "node:path";
import type {
	CursorQuery as CursorPaginationQuery,
	FieldsConfig,
	FieldsQuery,
	MediaFileSorting,
	Page,
	PaginationQuery,
	SelectFields,
} from "@reelvault/sdk/common";
import { and, asc, eq, gt, gte, inArray, isNull, lt, type SQL } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { collectKeysetPages } from "@/integrations/drizzle-orm/query/keyset/keyset-pages.utils";
import { applyFields, includesField } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import type { PrimaryIdReadParams } from "@/integrations/drizzle-orm/query/primary-id.reader";
import { mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { selectManyWithFields } from "@/integrations/drizzle-orm/query/table-access/field-projection.utils";
import { findPageWithQueryMap } from "@/integrations/drizzle-orm/query/table-access/reads.reader";
import type { ProjectedSelectParams } from "@/integrations/drizzle-orm/query/table-access/table-access.types";
import {
	findCleanupDataForMediaFileIds,
	findGroupedCleanupDataForMediaFileIds,
	type MediaFileCleanupGroup,
} from "@/integrations/drizzle-orm/utils/media-cleanup.reader";
import {
	AUDIT_ROW_PAGE_SIZE,
	assembleRelations,
	canUseRelationBundle,
	type LoadedMediaFileRelations,
	type LocalMediaFileWithRelation,
	loadStreamCounts,
	type MediaFileQueryFilters,
	type MediaRelationClient,
	mediaFileQueryMap,
	mediaFiles,
	parseMediaFileRelations,
	parseMediaFileWithRelations,
	preparedAudioStreams,
	preparedLibraries,
	preparedMediaFileRelations,
	preparedMediaFileWithRelations,
	preparedSubtitles,
	preparedVideoStreams,
	relationProjections,
	streamsGateAllows,
	toSdkLibraryRelation,
	toWireMediaFileWithRelations,
} from "@/repositories/media/media-files.utils";
import { defineFindByIdForRead } from "@/repositories/shared/find-by-id-for-read.utils";
import { unique } from "@/utils/array/array.utils";
import { normalizePath } from "@/utils/filesystem/path.utils";

/**
 * The stream gate from the route's parsed `include` set: with `streams` absent
 * the stream rows (not the counts, not the library) skip their reads unless
 * `fields` names them. Internal callers pass no option and keep the default.
 */
export async function findPage<F extends string>(
	query?: PaginationQuery & CursorPaginationQuery & FieldsQuery<F> & MediaFileQueryFilters & MediaFileSorting,
	options?: { includeStreams?: boolean | undefined; includeConfiguration?: boolean | undefined },
): Promise<Page<SelectFields<LocalMediaFileWithRelation, F>>> {
	return await findPageWithQueryMap({
		access: mediaFiles,
		queryMap: mediaFileQueryMap,
		query,
		findMany: (params) =>
			findMany({ ...params, includeStreams: options?.includeStreams, includeConfiguration: options?.includeConfiguration }),
	});
}

export const findByIdForRead = defineFindByIdForRead<LocalMediaFileWithRelation>((params) => findByPrimaryId(params));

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
	includeStreams,
	includeConfiguration,
}: ProjectedSelectParams<F> & { includeStreams?: boolean | undefined; includeConfiguration?: boolean | undefined }): Promise<
	Array<SelectFields<LocalMediaFileWithRelation, F>>
> {
	// Field-projected root rows skip the widest columns (filePath, formatName,
	// …) right in SQL; id+libraryId are required so loadRelations can anchor.
	const projectionParams = {
		fields,
		required: ["id", "libraryId", ...(includeConfiguration ? ["filePath"] : [])],
		where,
		orderBy,
		limit,
		offset,
		tx,
	};
	let data: Awaited<ReturnType<typeof mediaFiles.selectMany>>;
	if (fields?.fields.length) {
		data = await selectManyWithFields(mediaFiles, projectionParams);
	} else {
		data = await mediaFiles.selectMany({ where, orderBy, limit, offset, tx });
	}
	const related = await loadRelations(data, tx, fields, includeStreams);

	const results: Array<SelectFields<LocalMediaFileWithRelation, F>> = [];
	for (const item of data) {
		const rel = related.get(item.id);
		if (!rel) continue;

		const projected = applyFields<LocalMediaFileWithRelation, F>(toWireMediaFileWithRelations({ ...item, ...rel }), fields);
		if (includeConfiguration) Reflect.set(projected, "filePath", item.filePath);

		results.push(projected);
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
export async function findExistingIds(ids: readonly string[], tx?: DatabaseTransaction): Promise<Set<string>> {
	return await mediaFiles.findExistingIds(ids, { tx });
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
	includeStreams,
	includeConfiguration,
}: PrimaryIdReadParams<F> & { includeStreams?: boolean | undefined; includeConfiguration?: boolean | undefined }): Promise<
	SelectFields<LocalMediaFileWithRelation, F> | undefined
> {
	// Single-row bundle: the row and its relations in one statement, so the
	// default read costs one query instead of row read + relation read. The
	// gated route read (no `streams` include, no field naming them) takes the
	// flat row + library path below instead of parsing stream JSON it deletes.
	if (canUseRelationBundle(fields) && streamsGateAllows(fields, includeStreams)) {
		const [row] = await preparedMediaFileWithRelations(databaseFactory.getClient({ tx })).execute({ id: primaryId });
		const merged = row ? parseMediaFileWithRelations(row) : undefined;
		if (!merged) return undefined;

		const projected = applyFields<LocalMediaFileWithRelation, F>(toWireMediaFileWithRelations(merged), fields);
		if (includeConfiguration) Reflect.set(projected, "filePath", merged.filePath);

		return projected;
	}

	const media = await mediaFiles.selectFirstById({ primaryId, tx });
	if (!media) return undefined;

	return await applyRelations(media, fields, tx, includeStreams, includeConfiguration);
}

/** The row with its relation bundle applied, projected to the requested fields. */
async function applyRelations<F extends string>(
	media: typeof schema.mediaFiles.$inferSelect,
	fields: FieldsConfig<F> | undefined,
	tx: DatabaseTransaction | undefined,
	includeStreams?: boolean,
	includeConfiguration?: boolean,
): Promise<SelectFields<LocalMediaFileWithRelation, F> | undefined> {
	const relations = (await loadRelations([media], tx, fields, includeStreams)).get(media.id);
	if (!relations) return undefined;

	const projected = applyFields<LocalMediaFileWithRelation, F>(toWireMediaFileWithRelations({ ...media, ...relations }), fields);
	if (includeConfiguration) Reflect.set(projected, "filePath", media.filePath);

	return projected;
}

export async function findByFilePath<F extends string>({
	filePath,
	fields,
	tx,
}: {
	filePath: string;
	fields?: FieldsConfig<F> | undefined;
	tx?: DatabaseTransaction | undefined;
}): Promise<SelectFields<LocalMediaFileWithRelation, F> | undefined> {
	return await findOneHydrated(eq(schema.mediaFiles.filePath, filePath), fields, tx);
}

/** Shared single-row read: flat row + relation bundle + field selection. */
async function findOneHydrated<F extends string>(
	where: SQL,
	fields?: FieldsConfig<F>,
	tx?: DatabaseTransaction,
): Promise<SelectFields<LocalMediaFileWithRelation, F> | undefined> {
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

export async function findCleanupDataGroupedByMediaFileIds(mediaFileIds: readonly string[], tx?: DatabaseTransaction) {
	return await findGroupedCleanupDataForMediaFileIds(mediaFileIds, tx);
}

export type { MediaFileCleanupGroup };

export async function findCleanupData(mediaFileId: string, tx?: DatabaseTransaction) {
	return await findCleanupDataForMediaFileIds([mediaFileId], tx);
}

/**
 * Loads video/audio streams and the parent library for a set of media files.
 *
 * Takes the already-fetched media file rows (not just their IDs) so it can read `libraryId`
 * directly off them — previously this ran a second `SELECT * FROM media_files WHERE id IN (...)`
 * purely to recover `libraryId`, duplicating a query the caller had already made.
 */
export async function loadRelations<F extends string>(
	mediaFileRows: Array<{ id: string; libraryId: string }>,
	tx?: DatabaseTransaction,
	fields?: FieldsConfig<F>,
	includeStreams?: boolean,
): Promise<Map<string, LoadedMediaFileRelations>> {
	if (mediaFileRows.length === 0) return new Map();

	const mediaFileIds = mediaFileRows.map((mediaFile) => mediaFile.id);
	const client = databaseFactory.getClient({ tx });
	// Single-row bundle: one statement replaces the four batched reads when the
	// anchor is a single file and every relation is on the default projection.
	const onlyRow = mediaFileRows.length === 1 ? mediaFileRows[0] : undefined;
	const streamsAllowed = streamsGateAllows(fields, includeStreams);
	if (onlyRow && canUseRelationBundle(fields) && streamsAllowed) {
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
	const { videoStreams, audioStreams, subtitles, libraries } = await loadBatchedRelations(client, fields, {
		ids: mediaFileIds,
		libraryIds,
		streamsAllowed,
		sequential: tx !== undefined,
	});

	const { audioCounts, subtitleCounts } = await loadStreamCounts(client, mediaFileIdsJson, fields);

	return assembleRelations(mediaFileRows, { videoStreams, audioStreams, subtitles, libraries, audioCounts, subtitleCounts });
}

/** The four batched relation reads behind one page (or the non-bundle single-row path). */
async function loadBatchedRelations<F extends string>(
	client: MediaRelationClient,
	fields: FieldsConfig<F> | undefined,
	{ ids, libraryIds, streamsAllowed, sequential }: { ids: string[]; libraryIds: string[]; streamsAllowed: boolean; sequential: boolean },
) {
	const { videoProjection, audioProjection, libraryProjection, subtitleProjection } = relationProjections(fields);
	const mediaFileIdsJson = JSON.stringify(ids);
	const libraryIdsJson = JSON.stringify(libraryIds);

	const loadVideoStreams = (): PromiseLike<Array<typeof schema.mediaFileVideoStreams.$inferSelect>> => {
		if (videoProjection) {
			return client
				.select(videoProjection)
				.from(schema.mediaFileVideoStreams)
				.where(inArray(schema.mediaFileVideoStreams.mediaFileId, ids));
		}
		if (includesField(fields, "videoStreams") && streamsAllowed) {
			return preparedVideoStreams(client).execute({ ids: mediaFileIdsJson });
		}

		return Promise.resolve([]);
	};

	const loadAudioStreams = (): PromiseLike<Array<typeof schema.mediaFileAudioStreams.$inferSelect>> => {
		if (audioProjection) {
			return client
				.select(audioProjection)
				.from(schema.mediaFileAudioStreams)
				.where(inArray(schema.mediaFileAudioStreams.mediaFileId, ids));
		}
		if (includesField(fields, "audioStreams") && streamsAllowed) {
			return preparedAudioStreams(client).execute({ ids: mediaFileIdsJson });
		}

		return Promise.resolve([]);
	};

	// The SDK media-file contract predates local videos: expose them as movies
	// there, while the library endpoints keep reporting the real type.
	const loadLibraries = async (): Promise<Array<LocalMediaFileWithRelation["library"]>> => {
		if (libraryProjection) {
			const rows = await client.select(libraryProjection).from(schema.libraries).where(inArray(schema.libraries.id, libraryIds));

			return rows.map((row) => toSdkLibraryRelation(row));
		}
		if (libraryIds.length > 0) {
			const rows = await preparedLibraries(client).execute({ ids: libraryIdsJson });

			return rows.map((row) => toSdkLibraryRelation(row));
		}

		return [];
	};

	const loadSubtitles = (): PromiseLike<Array<typeof schema.subtitles.$inferSelect>> => {
		if (subtitleProjection) {
			return client.select(subtitleProjection).from(schema.subtitles).where(inArray(schema.subtitles.mediaFileId, ids));
		}
		if (includesField(fields, "subtitles") && streamsAllowed) {
			return preparedSubtitles(client).execute({ ids: mediaFileIdsJson });
		}

		return Promise.resolve([]);
	};

	if (sequential) {
		// awaits: sequential — inside a transaction every statement is awaited one after another, reads included, so a rejected read cannot leave a sibling statement in flight past the rollback.
		const videoStreams = await loadVideoStreams();
		const audioStreams = await loadAudioStreams();
		const subtitles = await loadSubtitles();
		const libraries = await loadLibraries();

		return { videoStreams, audioStreams, subtitles, libraries };
	}

	const [videoStreams, audioStreams, subtitles, libraries] = await Promise.all([
		loadVideoStreams(),
		loadAudioStreams(),
		loadSubtitles(),
		loadLibraries(),
	]);

	return { videoStreams, audioStreams, subtitles, libraries };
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
