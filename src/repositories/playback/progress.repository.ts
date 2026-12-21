import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { excludedColumn } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { createPreparedQuery } from "@/integrations/drizzle-orm/query/prepared-queries.utils";
import { mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { defineTableAccess } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import { mediaFiles } from "@/repositories/media/media-files.utils";
import { unique } from "@/utils/array/array.utils";
import { isNullish } from "@/utils/types/type.utils";

const playbackProgress = defineTableAccess("playbackProgress", { primaryKeyColumn: "id" });

/**
 * Fixed-shape playback queries. Inserts bind `id`/timestamps explicitly because
 * `$defaultFn` values freeze at `prepare()` time.
 */
const preparedFindProgressUpdateData = createPreparedQuery((client) =>
	client
		.select({
			id: schema.mediaFiles.id,
			duration: schema.mediaFiles.duration,
			metadataId: schema.mediaFiles.metadataId,
			completed: schema.playbackProgress.completed,
			position: schema.playbackProgress.position,
			audioStreamIndex: schema.playbackProgress.audioStreamIndex,
			subtitleId: schema.playbackProgress.subtitleId,
		})
		.from(schema.mediaFiles)
		.leftJoin(
			schema.playbackProgress,
			and(
				eq(schema.playbackProgress.mediaFileId, schema.mediaFiles.id),
				eq(schema.playbackProgress.profileId, sql.placeholder("profileId")),
			),
		)
		.where(eq(schema.mediaFiles.id, sql.placeholder("fileId")))
		.limit(1)
		.prepare(),
);

const preparedFindMediaFileWithMetadata = createPreparedQuery((client) =>
	client
		.select({
			id: schema.mediaFiles.id,
			metadataId: schema.mediaFiles.metadataId,
			movieId: schema.mediaFiles.movieId,
			episodeId: schema.mediaFiles.episodeId,
		})
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.id, sql.placeholder("fileId")))
		.limit(1)
		.prepare(),
);

/** The upsert statement with or without the audio/subtitle columns, so each shape is prepared once. */
function buildUpsertProgress(client: DatabaseTransaction, withAudio: boolean, withSubtitle: boolean) {
	const updateSet = {
		position: sql.placeholder("position"),
		duration: sql.placeholder("duration"),
		completed: sql.placeholder("completed"),
		updatedAt: sql.placeholder("updatedAt"),
		...(withAudio ? { audioStreamIndex: sql.placeholder("audioStreamIndex") } : {}),
		...(withSubtitle ? { subtitleId: sql.placeholder("subtitleId") } : {}),
	};

	return client
		.insert(schema.playbackProgress)
		.values({
			id: sql.placeholder("id"),
			profileId: sql.placeholder("profileId"),
			mediaFileId: sql.placeholder("fileId"),
			position: sql.placeholder("position"),
			duration: sql.placeholder("duration"),
			completed: sql.placeholder("completed"),
			audioStreamIndex: sql.placeholder("audioStreamIndex"),
			subtitleId: sql.placeholder("subtitleId"),
			createdAt: sql.placeholder("createdAt"),
			updatedAt: sql.placeholder("updatedAt"),
		})
		.onConflictDoUpdate({
			target: [schema.playbackProgress.profileId, schema.playbackProgress.mediaFileId],
			set: updateSet,
		})
		.prepare();
}

const preparedUpsertProgress = {
	audioSubtitle: createPreparedQuery((client) => buildUpsertProgress(client, true, true)),
	audio: createPreparedQuery((client) => buildUpsertProgress(client, true, false)),
	subtitle: createPreparedQuery((client) => buildUpsertProgress(client, false, true)),
	none: createPreparedQuery((client) => buildUpsertProgress(client, false, false)),
};

function selectUpsertProgressPrepared(hasAudio: boolean, hasSubtitle: boolean) {
	if (hasAudio && hasSubtitle) return preparedUpsertProgress.audioSubtitle;

	if (hasAudio) return preparedUpsertProgress.audio;

	if (hasSubtitle) return preparedUpsertProgress.subtitle;

	return preparedUpsertProgress.none;
}

/** Distinct profiles that have watched any file of this metadata row. */
export async function findViewerProfilesByMetadataId(metadataId: string): Promise<Array<{ profileId: string; userId: string }>> {
	// A profile with progress on several files of one title joins once per file;
	// the caller (notification fan-out) needs one row per profile.
	return await databaseFactory
		.getClient()
		.selectDistinct({ profileId: schema.playbackProgress.profileId, userId: schema.profiles.userId })
		.from(schema.playbackProgress)
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, schema.playbackProgress.mediaFileId))
		.innerJoin(schema.profiles, eq(schema.profiles.id, schema.playbackProgress.profileId))
		.where(eq(schema.mediaFiles.metadataId, metadataId));
}

export async function findProgressUpdateData(fileId: string, profileId: string) {
	const [row] = await preparedFindProgressUpdateData(databaseFactory.getClient()).execute({ fileId, profileId });

	if (!row) {
		return { mediaFile: undefined, existingProgress: undefined };
	}

	return {
		mediaFile: { id: row.id, duration: row.duration, metadataId: row.metadataId },
		existingProgress: isNullish(row.completed)
			? undefined
			: {
					completed: row.completed,
					position: row.position,
					audioStreamIndex: row.audioStreamIndex,
					subtitleId: row.subtitleId,
				},
	};
}

export async function findMediaFileWithMetadata(fileId: string) {
	const [row] = await preparedFindMediaFileWithMetadata(databaseFactory.getClient()).execute({ fileId });

	return row;
}

/** One progress row of {@link findEpisodeProgressData}: the columns `getPlaybackItemStatus` decides from. */
export type EpisodeProgressRow = Pick<
	typeof schema.playbackProgress.$inferSelect,
	"mediaFileId" | "position" | "duration" | "completed" | "updatedAt"
>;

/** Title id -> title type for the given titles. A missing title stays absent from the map. */
export async function findMetadataTypesByIds(metadataIds: readonly string[]): Promise<Map<string, string>> {
	if (metadataIds.length === 0) return new Map();

	const rows = await databaseFactory
		.getClient()
		.select({ id: schema.metadata.id, type: schema.metadata.type })
		.from(schema.metadata)
		.where(inArray(schema.metadata.id, unique(metadataIds)));

	return new Map(rows.map((row) => [row.id, row.type]));
}

/**
 * Season id -> title id and title type, for a page of episodes that needs
 * each one's title. The type is null when the title row is missing (left
 * join), so the caller can tell a dangling season from a movie or series.
 */
export async function findSeasonsMetadataIds(
	seasonIds: readonly string[],
): Promise<Array<{ id: string; metadataId: string; metadataType: string | null }>> {
	if (seasonIds.length === 0) return [];

	const client = databaseFactory.getClient();

	return await client
		.select({ id: schema.seasons.id, metadataId: schema.seasons.metadataId, metadataType: schema.metadata.type })
		.from(schema.seasons)
		.leftJoin(schema.metadata, eq(schema.metadata.id, schema.seasons.metadataId))
		.where(inArray(schema.seasons.id, [...new Set(seasonIds)]));
}

/**
 * The lean inputs of one episode's watch state: its season's title probe
 * (`metadataId` plus the title type, `undefined` when the season is missing,
 * a null type when the title row is) and the profile's progress rows on this
 * episode's files of that title, in media-file creation order — the order
 * the whole-title read's media-file scan feeds the latest-wins pick. The
 * episode must belong to the title through its season, and a file of another
 * title never counts, exactly as the whole-title read scopes both.
 */
export async function findEpisodeProgressData(
	episodeId: string,
	seasonId: string,
	profileId: string,
): Promise<{ season: { metadataId: string; metadataType: string | null } | undefined; rows: EpisodeProgressRow[] }> {
	const client = databaseFactory.getClient();
	const [season] = await client
		.select({ metadataId: schema.seasons.metadataId, metadataType: schema.metadata.type })
		.from(schema.seasons)
		.leftJoin(schema.metadata, eq(schema.metadata.id, schema.seasons.metadataId))
		.where(eq(schema.seasons.id, seasonId))
		.limit(1);
	if (!season) return { season: undefined, rows: [] };

	const rows = await client
		.select({
			mediaFileId: schema.playbackProgress.mediaFileId,
			position: schema.playbackProgress.position,
			duration: schema.playbackProgress.duration,
			completed: schema.playbackProgress.completed,
			updatedAt: schema.playbackProgress.updatedAt,
		})
		.from(schema.episodes)
		.innerJoin(schema.seasons, and(eq(schema.seasons.id, schema.episodes.seasonId), eq(schema.seasons.metadataId, season.metadataId)))
		// INDEXED BY pins the per-episode seek: without it the planner rides
		// media_files_metadata_created_idx and walks every file of the title
		// for this one episode (measured ~0.08 ms vs ~0.02 ms on an 861-file
		// title). The index name is the one declared in media-files.schema.ts,
		// so a rename fails loudly here (findSeasonsProgressData precedent).
		.innerJoin(
			sql`${schema.mediaFiles} INDEXED BY ${sql.identifier("media_files_episode_idx")}`,
			and(eq(schema.mediaFiles.episodeId, schema.episodes.id), eq(schema.mediaFiles.metadataId, season.metadataId)),
		)
		.innerJoin(
			schema.playbackProgress,
			and(eq(schema.playbackProgress.mediaFileId, schema.mediaFiles.id), eq(schema.playbackProgress.profileId, profileId)),
		)
		.where(eq(schema.episodes.id, episodeId))
		.orderBy(asc(schema.mediaFiles.createdAt), sql`${schema.mediaFiles}.rowid ASC`);

	return { season, rows };
}

/** One progress row of {@link findEpisodesProgressData}: {@link EpisodeProgressRow} plus its episode and episode's title. */
export type EpisodeProgressBatchRow = EpisodeProgressRow & { episodeId: string; metadataId: string };

/**
 * The lean inputs of many episodes' watch states in one statement per chunk:
 * the profile's progress rows on the given episodes' files of the given
 * titles, in media-file creation order, so each episode's rows keep the
 * order {@link findEpisodeProgressData} returns them in. An episode belongs
 * to a title through its season and a file counts only under the title it
 * is catalogued under, exactly as the single-episode read scopes both; the
 * caller drops rows whose episode title is not the title it asked about.
 */
export async function findEpisodesProgressData(
	episodeIds: readonly string[],
	metadataIds: readonly string[],
	profileId: string,
): Promise<EpisodeProgressBatchRow[]> {
	if (episodeIds.length === 0 || metadataIds.length === 0) return [];

	const metadataIdList = [...new Set(metadataIds)];

	return await mapChunked([...new Set(episodeIds)], (chunkIds) =>
		databaseFactory
			.getClient()
			.select({
				episodeId: schema.episodes.id,
				metadataId: schema.seasons.metadataId,
				mediaFileId: schema.playbackProgress.mediaFileId,
				position: schema.playbackProgress.position,
				duration: schema.playbackProgress.duration,
				completed: schema.playbackProgress.completed,
				updatedAt: schema.playbackProgress.updatedAt,
			})
			.from(schema.episodes)
			.innerJoin(schema.seasons, eq(schema.seasons.id, schema.episodes.seasonId))
			.innerJoin(
				schema.mediaFiles,
				and(eq(schema.mediaFiles.episodeId, schema.episodes.id), eq(schema.mediaFiles.metadataId, schema.seasons.metadataId)),
			)
			.innerJoin(
				schema.playbackProgress,
				and(eq(schema.playbackProgress.mediaFileId, schema.mediaFiles.id), eq(schema.playbackProgress.profileId, profileId)),
			)
			.where(and(inArray(schema.episodes.id, chunkIds), inArray(schema.seasons.metadataId, metadataIdList)))
			.orderBy(asc(schema.mediaFiles.createdAt), sql`${schema.mediaFiles}.rowid ASC`),
	);
}

/** One file row of {@link findSeasonsProgressData}: the episode it belongs to and the profile's progress on it, if any. */
export interface SeasonProgressRow {
	seasonId: string;
	episodeId: string;
	episodeType: string;
	mediaFileId: string | null;
	position: number | null;
	duration: number | null;
	completed: boolean | null;
	updatedAt: Date | null;
}

/**
 * The lean inputs of many seasons' watch progress in one statement per chunk:
 * every episode of the given seasons with its media files (scoped to the
 * season's title, as in {@link findEpisodesProgressData}) and the profile's
 * progress row on each file, in media-file creation order. An episode with
 * no file of its title keeps one row with a null file, so the caller can
 * tell "no episodes" from "episodes without files"; with no profile every
 * progress column is null.
 */
export async function findSeasonsProgressData(seasonIds: readonly string[], profileId: string | undefined): Promise<SeasonProgressRow[]> {
	if (seasonIds.length === 0) return [];

	const profileCondition = profileId === undefined ? sql`1 = 0` : eq(schema.playbackProgress.profileId, profileId);

	return await mapChunked(unique(seasonIds), (chunkIds) =>
		databaseFactory
			.getClient()
			.select({
				seasonId: schema.episodes.seasonId,
				episodeId: schema.episodes.id,
				episodeType: schema.episodes.episodeType,
				// Schema-bound fragment, not the column: the INDEXED BY join below is
				// a SQL fragment, which the builder does not register as a joined
				// table for plain column fields (same rendering as the column).
				mediaFileId: sql<string | null>`${schema.mediaFiles.id}`,
				position: schema.playbackProgress.position,
				duration: schema.playbackProgress.duration,
				completed: schema.playbackProgress.completed,
				updatedAt: schema.playbackProgress.updatedAt,
			})
			.from(schema.episodes)
			.innerJoin(schema.seasons, eq(schema.seasons.id, schema.episodes.seasonId))
			// INDEXED BY pins the per-episode seek: without it the planner rides
			// media_files_metadata_created_idx and walks every file of the title
			// per episode (measured 27 ms vs 0.8 ms on a 480-episode season).
			// The index name is the one declared in media-files.schema.ts, so a
			// rename fails loudly here (intake.repository.ts precedent).
			.leftJoin(
				sql`${schema.mediaFiles} INDEXED BY ${sql.identifier("media_files_episode_idx")}`,
				and(eq(schema.mediaFiles.episodeId, schema.episodes.id), eq(schema.mediaFiles.metadataId, schema.seasons.metadataId)),
			)
			.leftJoin(schema.playbackProgress, and(eq(schema.playbackProgress.mediaFileId, schema.mediaFiles.id), profileCondition))
			.where(inArray(schema.seasons.id, chunkIds))
			.orderBy(asc(schema.mediaFiles.createdAt), sql`${schema.mediaFiles}.rowid ASC`),
	);
}

/** The ids among `fileIds` that exist as media files. */
export async function findExistingMediaFileIds(fileIds: readonly string[]): Promise<Set<string>> {
	return await mediaFiles.findExistingIds(fileIds);
}

/** One file as the bulk watch-state write reads it: duration, title and the profile's current progress. */
export interface WatchStateBulkRow {
	id: string;
	duration: number | null;
	metadataId: string;
	completed: boolean | null;
	audioStreamIndex: number | null;
	subtitleId: string | null;
}

/**
 * Bulk watch-state source data: the files and the profile's progress in one
 * statement per chunk instead of one read per file (the bulk endpoint accepts
 * up to 500 ids). Rows exist only for known files, so this also serves the
 * not-found precheck.
 */
export async function findWatchStateBulkData(profileId: string, fileIds: readonly string[]): Promise<WatchStateBulkRow[]> {
	return await mapChunked([...fileIds], (chunkIds) =>
		databaseFactory
			.getClient()
			.select({
				id: schema.mediaFiles.id,
				duration: schema.mediaFiles.duration,
				metadataId: schema.mediaFiles.metadataId,
				completed: schema.playbackProgress.completed,
				audioStreamIndex: schema.playbackProgress.audioStreamIndex,
				subtitleId: schema.playbackProgress.subtitleId,
			})
			.from(schema.mediaFiles)
			.leftJoin(
				schema.playbackProgress,
				and(eq(schema.playbackProgress.mediaFileId, schema.mediaFiles.id), eq(schema.playbackProgress.profileId, profileId)),
			)
			.where(inArray(schema.mediaFiles.id, chunkIds)),
	);
}

export async function upsertProgress({
	profileId,
	fileId,
	position,
	duration,
	completed,
	audioStreamIndex,
	subtitleId,
	tx,
}: {
	profileId: string;
	fileId: string;
	position: number;
	duration: number;
	completed: boolean;
	audioStreamIndex?: number | null | undefined;
	subtitleId?: string | null | undefined;
	tx?: DatabaseTransaction | undefined;
}): Promise<void> {
	const now = new Date();
	const prepared = selectUpsertProgressPrepared(audioStreamIndex !== undefined, subtitleId !== undefined);

	await prepared(databaseFactory.getClient({ tx })).execute({
		id: Bun.randomUUIDv7(),
		profileId,
		fileId,
		position,
		duration,
		completed,
		audioStreamIndex: audioStreamIndex ?? null,
		subtitleId: subtitleId ?? null,
		createdAt: now,
		updatedAt: now,
	});
}

/** Inserts an adopted progress row with its original dismissal timestamp; conflicts are reported by the planner, never merged. */
export async function upsertAdoptedProgress({
	id,
	profileId,
	fileId,
	position,
	duration,
	completed,
	audioStreamIndex,
	subtitleId,
	dismissedAt,
	createdAt,
	updatedAt,
	tx,
}: {
	id: string;
	profileId: string;
	fileId: string;
	position: number;
	duration: number;
	completed: boolean;
	audioStreamIndex: number | null;
	subtitleId: string | null;
	dismissedAt: Date | null;
	createdAt: Date;
	updatedAt: Date;
	tx?: DatabaseTransaction | undefined;
}): Promise<boolean> {
	const [created] = await databaseFactory
		.getClient({ tx })
		.insert(schema.playbackProgress)
		.values({
			id,
			profileId,
			mediaFileId: fileId,
			position,
			duration,
			completed,
			audioStreamIndex,
			subtitleId,
			dismissedAt,
			createdAt,
			updatedAt,
		})
		.onConflictDoNothing()
		.returning({ id: schema.playbackProgress.id });

	return created !== undefined;
}

/** Bulk variant of {@link upsertProgress}: one statement writes every file's row. */
export async function upsertProgressBulk({
	profileId,
	rows,
	tx,
}: {
	profileId: string;
	rows: Array<{
		fileId: string;
		position: number;
		duration: number;
		completed: boolean;
		audioStreamIndex: number | null;
		subtitleId: string | null;
	}>;
	tx?: DatabaseTransaction | undefined;
}): Promise<void> {
	if (rows.length === 0) return;

	const now = new Date();
	await playbackProgress.upsert({
		values: rows.map((row) => ({
			id: Bun.randomUUIDv7(),
			profileId,
			mediaFileId: row.fileId,
			position: row.position,
			duration: row.duration,
			completed: row.completed,
			audioStreamIndex: row.audioStreamIndex,
			subtitleId: row.subtitleId,
			createdAt: now,
			updatedAt: now,
		})),
		target: [playbackProgress.table.profileId, playbackProgress.table.mediaFileId],
		set: {
			position: excludedColumn(playbackProgress.table.position),
			duration: excludedColumn(playbackProgress.table.duration),
			completed: excludedColumn(playbackProgress.table.completed),
			audioStreamIndex: excludedColumn(playbackProgress.table.audioStreamIndex),
			subtitleId: excludedColumn(playbackProgress.table.subtitleId),
			updatedAt: excludedColumn(playbackProgress.table.updatedAt),
		},
		tx,
	});
}

export async function deleteProgress(profileId: string, fileId: string, tx?: DatabaseTransaction): Promise<void> {
	await databaseFactory
		.getClient({ tx })
		.delete(schema.playbackProgress)
		.where(and(eq(schema.playbackProgress.profileId, profileId), eq(schema.playbackProgress.mediaFileId, fileId)));
}

export async function deleteProgressForFiles(profileId: string, fileIds: readonly string[], tx?: DatabaseTransaction): Promise<void> {
	await databaseFactory
		.getClient({ tx })
		.delete(schema.playbackProgress)
		.where(and(eq(schema.playbackProgress.profileId, profileId), inArray(schema.playbackProgress.mediaFileId, [...fileIds])));
}

/** The profile's progress rows for the media files that belong to the title. */
function titleProgressFilter(profileId: string, metadataId: string, client: ReturnType<typeof databaseFactory.getClient>) {
	return and(
		eq(schema.playbackProgress.profileId, profileId),
		inArray(
			schema.playbackProgress.mediaFileId,
			client.select({ id: schema.mediaFiles.id }).from(schema.mediaFiles).where(eq(schema.mediaFiles.metadataId, metadataId)),
		),
	);
}

/** Hides a title from "Continue watching" without touching resume positions: it returns once any of its files is played again. */
export async function dismissContinueWatching(profileId: string, metadataId: string, tx?: DatabaseTransaction): Promise<void> {
	const client = databaseFactory.getClient({ tx });
	await client
		.update(schema.playbackProgress)
		.set({ dismissedAt: new Date() })
		.where(titleProgressFilter(profileId, metadataId, client));
}

/** Brings a dismissed title back to "Continue watching" by clearing the dismissal stamp on its progress rows. */
export async function restoreContinueWatching(profileId: string, metadataId: string, tx?: DatabaseTransaction): Promise<void> {
	const client = databaseFactory.getClient({ tx });
	await client
		.update(schema.playbackProgress)
		.set({ dismissedAt: null })
		.where(titleProgressFilter(profileId, metadataId, client));
}

export async function deleteMetadataProgress(profileId: string, metadataId: string, tx?: DatabaseTransaction): Promise<void> {
	const client = databaseFactory.getClient({ tx });
	await client.delete(schema.playbackProgress).where(titleProgressFilter(profileId, metadataId, client));
}
