import { and, desc, eq, type SQL, type SQLChunk, sql } from "drizzle-orm";
import { systemSettingsStore } from "@/config/system-settings.store";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { createPreparedQuery } from "@/integrations/drizzle-orm/query/prepared-queries.utils";
import {
	aliasedColumns,
	booleanKeysOf,
	dateKeysOf,
	orderedJsonArray,
	parseJsonRelationArray,
	type RelationJsonKeys,
	relationJsonArray,
	relationJsonArrayOver,
} from "@/integrations/drizzle-orm/utils/relation-json.utils";
import { groupBy, toMap, unique } from "@/utils/array/array.utils";
import {
	type EpisodeRow,
	episodeKeys,
	metadataIdsJsonTable,
	noRevive,
	type PlaybackRelationClient,
	type SeasonRow,
	seasonKeys,
	seasonsAndEpisodesJson,
} from "./seasons.reader";

/**
 * Fixed-shape reads of the playback view and grid paths: prepared once per
 * connection instead of rebuilt for every progress view, smart-play read and
 * continue-watching page.
 */
const progressColumns = {
	mediaFileId: schema.playbackProgress.mediaFileId,
	episodeId: schema.mediaFiles.episodeId,
	movieId: schema.mediaFiles.movieId,
	position: schema.playbackProgress.position,
	duration: schema.playbackProgress.duration,
	completed: schema.playbackProgress.completed,
	audioStreamIndex: schema.playbackProgress.audioStreamIndex,
	subtitleId: schema.playbackProgress.subtitleId,
	updatedAt: schema.playbackProgress.updatedAt,
};

const preparedProgressRows = createPreparedQuery((client: PlaybackRelationClient) =>
	client
		.select(progressColumns)
		.from(schema.playbackProgress)
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, schema.playbackProgress.mediaFileId))
		.where(
			and(
				eq(schema.playbackProgress.profileId, sql.placeholder("profileId")),
				eq(schema.mediaFiles.metadataId, sql.placeholder("metadataId")),
			),
		)
		// Newest first: movie smart-play resumes the first row, so the order must be explicit.
		.orderBy(desc(schema.playbackProgress.updatedAt))
		.prepare(),
);

const mediaFileColumns = {
	id: schema.mediaFiles.id,
	movieId: schema.mediaFiles.movieId,
	episodeId: schema.mediaFiles.episodeId,
	isDefault: schema.mediaFiles.isDefault,
	updatedAt: schema.mediaFiles.updatedAt,
};

const metadataColumns = {
	type: schema.metadata.type,
	numberingMode: schema.metadata.numberingMode,
	title: schema.metadata.title,
	releaseDate: schema.metadata.releaseDate,
};

const batchMetadataColumns = {
	id: schema.metadata.id,
	...metadataColumns,
};

type SmartPlayMediaFile = Pick<typeof schema.mediaFiles.$inferSelect, "id" | "movieId" | "episodeId" | "isDefault" | "updatedAt">;
type SmartPlayBatchMediaFile = SmartPlayMediaFile & { metadataId: string };
type SmartPlayProgressRow = Pick<
	typeof schema.playbackProgress.$inferSelect,
	"mediaFileId" | "position" | "duration" | "completed" | "audioStreamIndex" | "subtitleId" | "updatedAt"
> &
	Pick<typeof schema.mediaFiles.$inferSelect, "episodeId" | "movieId">;
type SmartPlayBatchProgressRow = SmartPlayProgressRow & { metadataId: string };
type SmartPlayMetadataRow = Pick<typeof schema.metadata.$inferSelect, "type" | "numberingMode" | "title" | "releaseDate">;
type SmartPlayBatchMetadataRow = SmartPlayMetadataRow & { id: string };
interface SmartPlayWatchlistRow {
	metadataId: string;
}

const mediaFileKeys = Object.keys(mediaFileColumns);
const batchMediaFileKeys = [...mediaFileKeys, "metadataId"];
const progressKeys = Object.keys(progressColumns);
const batchProgressKeys = [...progressKeys, "metadataId"];
const metadataKeys = Object.keys(metadataColumns);
const batchMetadataKeys = [...metadataKeys, "id"];
const watchlistColumns = { metadataId: schema.watchlist.metadataId };
const watchlistKeys = Object.keys(watchlistColumns);
const mediaFileRevive: RelationJsonKeys = { booleanKeys: booleanKeysOf(mediaFileColumns), dateKeys: dateKeysOf(mediaFileColumns) };
const progressRevive: RelationJsonKeys = { booleanKeys: booleanKeysOf(progressColumns), dateKeys: dateKeysOf(progressColumns) };

/**
 * Media files, the profile's progress, the title row (type + numbering mode) and
 * (for series) seasons + episodes in one statement: `json_group_array` subqueries
 * over one metadata scope, replacing the media+progress pair, the seasons+episodes
 * read and the title-row lookup (single and batch-50 measured equal or faster,
 * payloads identical). The batch shape carries `metadataId` on the media/progress
 * arrays and `id` on the title rows so the caller can group them; it also carries
 * the profile's watchlist flags for the same id list (measured 0.16 → 0.10 ms
 * for 50 ids, replacing the separate watchlist read).
 */
/** The profile's progress rows for a metadata scope, newest first, as one JSON column. */
function progressRowsJson(selectList: SQLChunk, pairs: SQLChunk[], metadataScope: SQL) {
	return orderedJsonArray(
		selectList,
		pairs,
		sql`${schema.playbackProgress} JOIN ${schema.mediaFiles} ON ${schema.mediaFiles.id} = ${schema.playbackProgress.mediaFileId} WHERE ${schema.playbackProgress.profileId} = ${sql.placeholder("profileId")} AND ${schema.mediaFiles.metadataId} ${metadataScope}`,
		sql`${schema.playbackProgress.updatedAt} DESC`,
	);
}

function smartPlayDataQuery(batch: boolean) {
	const progress = aliasedColumns(batch ? { ...progressColumns, metadataId: schema.mediaFiles.metadataId } : progressColumns, "");
	const metadataScope = batch ? sql`IN ${metadataIdsJsonTable}` : sql`= ${sql.placeholder("metadataId")}`;
	const watchlistedIds = relationJsonArrayOver(
		watchlistColumns,
		sql`${schema.watchlist} WHERE ${schema.watchlist.profileId} = ${sql.placeholder("profileId")} AND ${schema.watchlist.metadataId} ${metadataScope}`,
	);

	return createPreparedQuery((client: PlaybackRelationClient) =>
		client
			.select({
				mediaFiles: relationJsonArrayOver(
					batch ? { ...mediaFileColumns, metadataId: schema.mediaFiles.metadataId } : mediaFileColumns,
					sql`${schema.mediaFiles} WHERE ${schema.mediaFiles.metadataId} ${metadataScope}`,
				),
				progressRows: progressRowsJson(progress.selectList, progress.pairs, metadataScope),
				...seasonsAndEpisodesJson(metadataScope, false),
				metadataRows: relationJsonArrayOver(
					batch ? batchMetadataColumns : metadataColumns,
					sql`${schema.metadata} WHERE ${schema.metadata.id} ${metadataScope}`,
				),
				...(batch ? { watchlistedIds } : {}),
			})
			.from(sql`(SELECT 1)`)
			.prepare(),
	);
}

const preparedSmartPlayData = smartPlayDataQuery(false);
const preparedSmartPlayBatchData = smartPlayDataQuery(true);

/**
 * One watch-status aggregate per requested id, computed in SQL: the title
 * type, the playable/watched/progress episode counts of a series and the
 * latest progress row of a movie. Playable means a regular episode with at
 * least one media file of the title; an episode (or movie) is watched when
 * its newest progress row is completed or past the completion threshold,
 * in progress when that row's position is past zero — the same decisions
 * the JS progress computation makes. Newest wins by `updated_at`, ties by
 * the file's creation order, matching the media-file scan order the JS
 * latest-wins pick sees. Raw SQL because the query builder cannot express
 * the ranked latest-per-episode CTEs; schema tables/columns interpolated.
 * `ids` and `playable` are materialized (each is read by several CTEs and
 * was otherwise re-evaluated per reference), the episode ranking is driven
 * from `playable` so it seeks per requested episode instead of scanning
 * the profile's whole progress table, and the three counts are grouped
 * aggregates joined by id instead of correlated subqueries.
 */
export interface WatchStatusBatchRow {
	metadataId: string;
	type: string | null;
	totalPlayable: number;
	completedEpisodes: number;
	progressEpisodes: number;
	moviePosition: number | null;
	movieDuration: number | null;
	movieCompleted: number | null;
}

const watchStatusKeys: Array<keyof WatchStatusBatchRow> = [
	"metadataId",
	"type",
	"totalPlayable",
	"completedEpisodes",
	"progressEpisodes",
	"moviePosition",
	"movieDuration",
	"movieCompleted",
];

const preparedWatchStatusBatchData = createPreparedQuery((client: PlaybackRelationClient) =>
	client
		.select({
			rows: relationJsonArray(sql`
				SELECT json_group_array(json_object('metadataId', aggregate."metadataId", 'type', aggregate."type", 'totalPlayable', aggregate."totalPlayable", 'completedEpisodes', aggregate."completedEpisodes", 'progressEpisodes', aggregate."progressEpisodes", 'moviePosition', aggregate."moviePosition", 'movieDuration', aggregate."movieDuration", 'movieCompleted', aggregate."movieCompleted"))
				FROM (
					WITH ids AS MATERIALIZED (
						SELECT value AS metadata_id, key AS ord FROM json_each(${sql.placeholder("ids")})
					),
					meta AS (
						SELECT ids.metadata_id AS metadata_id, ${schema.metadata.type} AS type
						FROM ids
						LEFT JOIN ${schema.metadata} ON ${schema.metadata.id} = ids.metadata_id
					),
					playable AS MATERIALIZED (
						SELECT ${schema.seasons.metadataId} AS metadata_id, ${schema.episodes.id} AS episode_id
						FROM ${schema.episodes}
						JOIN ${schema.seasons} ON ${schema.seasons.id} = ${schema.episodes.seasonId}
						WHERE COALESCE(${schema.episodes.episodeType}, 'regular') = 'regular'
							AND ${schema.seasons.metadataId} IN (SELECT metadata_id FROM ids)
							AND EXISTS (SELECT 1 FROM ${schema.mediaFiles} WHERE ${schema.mediaFiles.metadataId} = ${schema.seasons.metadataId} AND ${schema.mediaFiles.episodeId} = ${schema.episodes.id})
					),
					ranked_episode AS (
						SELECT ${schema.mediaFiles.metadataId} AS metadata_id, ${schema.mediaFiles.episodeId} AS episode_id, ${schema.playbackProgress.position} AS position, ${schema.playbackProgress.duration} AS duration, ${schema.playbackProgress.completed} AS completed,
							ROW_NUMBER() OVER (PARTITION BY ${schema.mediaFiles.episodeId} ORDER BY ${schema.playbackProgress.updatedAt} DESC, ${schema.mediaFiles.createdAt} ASC, ${schema.mediaFiles}.rowid ASC) AS rn
						FROM playable
						CROSS JOIN ${schema.mediaFiles} ON ${schema.mediaFiles.episodeId} = playable.episode_id AND ${schema.mediaFiles.metadataId} = playable.metadata_id
						CROSS JOIN ${schema.playbackProgress} ON ${schema.playbackProgress.mediaFileId} = ${schema.mediaFiles.id}
						WHERE ${schema.playbackProgress.profileId} = ${sql.placeholder("profileId")}
					),
					episode_latest AS (
						SELECT metadata_id, episode_id, position, duration, completed FROM ranked_episode WHERE rn = 1
					),
					ranked_movie AS (
						SELECT ${schema.mediaFiles.metadataId} AS metadata_id, ${schema.playbackProgress.position} AS position, ${schema.playbackProgress.duration} AS duration, ${schema.playbackProgress.completed} AS completed,
							ROW_NUMBER() OVER (PARTITION BY ${schema.mediaFiles.metadataId} ORDER BY ${schema.playbackProgress.updatedAt} DESC, ${schema.mediaFiles.createdAt} ASC, ${schema.mediaFiles}.rowid ASC) AS rn
						FROM ${schema.playbackProgress}
						JOIN ${schema.mediaFiles} ON ${schema.mediaFiles.id} = ${schema.playbackProgress.mediaFileId}
						WHERE ${schema.playbackProgress.profileId} = ${sql.placeholder("profileId")}
							AND ${schema.mediaFiles.movieId} IS NOT NULL
							AND ${schema.mediaFiles.metadataId} IN (SELECT metadata_id FROM ids)
					),
					movie_latest AS (
						SELECT metadata_id, position, duration, completed FROM ranked_movie WHERE rn = 1
					),
					playable_counts AS MATERIALIZED (
						SELECT metadata_id, COUNT(*) AS total_playable FROM playable GROUP BY metadata_id
					),
					episode_counts AS MATERIALIZED (
						SELECT metadata_id,
							SUM(CASE WHEN completed != 0 OR (duration > 0 AND CAST(position AS REAL) / duration >= ${sql.placeholder("threshold")}) THEN 1 ELSE 0 END) AS completed_episodes,
							SUM(CASE WHEN completed != 0 OR position > 0 OR (duration > 0 AND CAST(position AS REAL) / duration >= ${sql.placeholder("threshold")}) THEN 1 ELSE 0 END) AS progress_episodes
						FROM episode_latest GROUP BY metadata_id
					)
					SELECT ids.metadata_id AS "metadataId", meta.type AS "type",
						COALESCE(playable_counts.total_playable, 0) AS "totalPlayable",
						COALESCE(episode_counts.completed_episodes, 0) AS "completedEpisodes",
						COALESCE(episode_counts.progress_episodes, 0) AS "progressEpisodes",
						movie_latest.position AS "moviePosition", movie_latest.duration AS "movieDuration", movie_latest.completed AS "movieCompleted"
					FROM ids
					LEFT JOIN meta ON meta.metadata_id = ids.metadata_id
					LEFT JOIN movie_latest ON movie_latest.metadata_id = ids.metadata_id
					LEFT JOIN playable_counts ON playable_counts.metadata_id = ids.metadata_id
					LEFT JOIN episode_counts ON episode_counts.metadata_id = ids.metadata_id
					ORDER BY ids.ord ASC
				) aggregate
			`),
		})
		.from(sql`(SELECT 1)`)
		.prepare(),
);

export async function findProgressRows(metadataId: string, profileId: string) {
	return await preparedProgressRows(databaseFactory.getClient()).execute({ metadataId, profileId });
}

/** Number of special rows a series has, independent of the viewer's display policy. */
export async function countSpecialEpisodes(metadataId: string): Promise<number> {
	const rows = await databaseFactory
		.getClient()
		.select({ id: schema.episodes.id })
		.from(schema.episodes)
		.innerJoin(schema.seasons, eq(schema.seasons.id, schema.episodes.seasonId))
		.where(and(eq(schema.seasons.metadataId, metadataId), eq(schema.episodes.episodeType, "special")));

	return rows.length;
}

/** Every episode of a series with the numbers needed to validate and order it. */
export async function findEpisodeOrderRows(metadataId: string): Promise<{
	numberingMode: string | null;
	rows: Array<{
		id: string;
		seasonId: string;
		seasonNumber: number;
		episodeNumber: number;
		absoluteNumber: number | null;
	}>;
}> {
	const client = databaseFactory.getClient();
	const [metadataRows, episodeRows] = await Promise.all([
		client.select({ numberingMode: schema.metadata.numberingMode }).from(schema.metadata).where(eq(schema.metadata.id, metadataId)),
		client
			.select({
				id: schema.episodes.id,
				seasonId: schema.episodes.seasonId,
				seasonNumber: schema.seasons.seasonNumber,
				episodeNumber: schema.episodes.episodeNumber,
				absoluteNumber: schema.episodes.absoluteNumber,
			})
			.from(schema.episodes)
			.innerJoin(schema.seasons, eq(schema.seasons.id, schema.episodes.seasonId))
			.where(eq(schema.seasons.metadataId, metadataId))
			.orderBy(schema.seasons.seasonNumber, schema.episodes.episodeNumber),
	]);

	return { numberingMode: metadataRows[0]?.numberingMode ?? null, rows: episodeRows };
}

/**
 * Smart-play source data of one title: its media files, the profile's progress, the
 * title row (type + numbering mode) and, for series, the seasons and episodes — all
 * in the one prepared statement, so the title-row lookup costs no extra round trip.
 */
export async function findPlaybackProgressAndSmartPlayData(metadataId: string, profileId: string) {
	const client = databaseFactory.getClient();
	const [smartPlay] = await preparedSmartPlayData(client).execute({ metadataId, profileId });
	if (!smartPlay) return null;

	const metadataRows = parseJsonRelationArray<SmartPlayMetadataRow>(smartPlay.metadataRows, metadataKeys, noRevive);
	const metadata = metadataRows[0];
	if (!metadata) return null;

	const mediaFiles = parseJsonRelationArray<SmartPlayMediaFile>(smartPlay.mediaFiles, mediaFileKeys, mediaFileRevive);
	const progressRows = parseJsonRelationArray<SmartPlayProgressRow>(smartPlay.progressRows, progressKeys, progressRevive);
	const seasons = parseJsonRelationArray<SeasonRow>(smartPlay.seasons, seasonKeys, noRevive);
	const episodes = parseJsonRelationArray<EpisodeRow>(smartPlay.episodes, episodeKeys, noRevive);

	return { metadata, mediaFiles, progressRows, seasons, episodes };
}

/** Full media-file rows for the details view, which ships the root rows verbatim. */
const detailsMediaFileColumns = {
	id: schema.mediaFiles.id,
	libraryId: schema.mediaFiles.libraryId,
	metadataId: schema.mediaFiles.metadataId,
	movieId: schema.mediaFiles.movieId,
	episodeId: schema.mediaFiles.episodeId,
	filePath: schema.mediaFiles.filePath,
	fileName: schema.mediaFiles.fileName,
	formatName: schema.mediaFiles.formatName,
	duration: schema.mediaFiles.duration,
	size: schema.mediaFiles.size,
	sourceMtimeMs: schema.mediaFiles.sourceMtimeMs,
	bitRate: schema.mediaFiles.bitRate,
	source: schema.mediaFiles.source,
	edition: schema.mediaFiles.edition,
	qualityTag: schema.mediaFiles.qualityTag,
	isDefault: schema.mediaFiles.isDefault,
	isEnabled: schema.mediaFiles.isEnabled,
	createdAt: schema.mediaFiles.createdAt,
	updatedAt: schema.mediaFiles.updatedAt,
};

/** Full season rows for the details view. */
const detailsSeasonColumns = {
	id: schema.seasons.id,
	stableKey: schema.seasons.stableKey,
	metadataId: schema.seasons.metadataId,
	imageId: schema.seasons.imageId,
	seasonNumber: schema.seasons.seasonNumber,
	name: schema.seasons.name,
	overview: schema.seasons.overview,
	airDate: schema.seasons.airDate,
	status: schema.seasons.status,
	createdAt: schema.seasons.createdAt,
	updatedAt: schema.seasons.updatedAt,
};

/** The episode projection the details view ships — every episode column. */
const detailsEpisodeColumns = {
	id: schema.episodes.id,
	stableKey: schema.episodes.stableKey,
	seasonId: schema.episodes.seasonId,
	imageId: schema.episodes.imageId,
	episodeType: schema.episodes.episodeType,
	episodeNumber: schema.episodes.episodeNumber,
	absoluteNumber: schema.episodes.absoluteNumber,
	title: schema.episodes.title,
	overview: schema.episodes.overview,
	airDate: schema.episodes.airDate,
	createdAt: schema.episodes.createdAt,
	updatedAt: schema.episodes.updatedAt,
};

export type DetailsMediaFileRow = typeof schema.mediaFiles.$inferSelect;
export type DetailsSeasonRow = typeof schema.seasons.$inferSelect;
export type DetailsEpisodeRow = typeof schema.episodes.$inferSelect;

const detailsMediaFileKeys = Object.keys(detailsMediaFileColumns);
const detailsSeasonKeys = Object.keys(detailsSeasonColumns);
const detailsEpisodeKeys = Object.keys(detailsEpisodeColumns);
const detailsMediaFileRevive: RelationJsonKeys = {
	booleanKeys: booleanKeysOf(detailsMediaFileColumns),
	dateKeys: dateKeysOf(detailsMediaFileColumns),
};
const detailsSeasonRevive: RelationJsonKeys = {
	booleanKeys: booleanKeysOf(detailsSeasonColumns),
	dateKeys: dateKeysOf(detailsSeasonColumns),
};
const detailsEpisodeRevive: RelationJsonKeys = {
	booleanKeys: booleanKeysOf(detailsEpisodeColumns),
	dateKeys: dateKeysOf(detailsEpisodeColumns),
};

export const preparedDetailsData = createPreparedQuery((client: PlaybackRelationClient) => {
	const progress = aliasedColumns(progressColumns, "");
	const seasons = aliasedColumns(detailsSeasonColumns, "");
	const episodes = aliasedColumns(detailsEpisodeColumns, "");

	return client
		.select({
			mediaFiles: relationJsonArrayOver(
				detailsMediaFileColumns,
				sql`${schema.mediaFiles} WHERE ${schema.mediaFiles.metadataId} = ${sql.placeholder("metadataId")}`,
			),
			progressRows: progressRowsJson(progress.selectList, progress.pairs, sql`= ${sql.placeholder("metadataId")}`),
			seasons: orderedJsonArray(
				seasons.selectList,
				seasons.pairs,
				sql`${schema.seasons} WHERE ${schema.seasons.metadataId} = ${sql.placeholder("metadataId")}`,
				sql`${schema.seasons.seasonNumber} ASC`,
			),
			episodes: orderedJsonArray(
				episodes.selectList,
				episodes.pairs,
				sql`${schema.episodes} JOIN ${schema.seasons} ON ${schema.seasons.id} = ${schema.episodes.seasonId} WHERE ${schema.seasons.metadataId} = ${sql.placeholder("metadataId")}`,
				sql`${schema.seasons.seasonNumber} ASC, ${schema.episodes.episodeNumber} ASC`,
			),
			isWatched:
				sql<number>`EXISTS(SELECT 1 FROM ${schema.watchedHistory} JOIN ${schema.mediaFiles} ON ${schema.mediaFiles.id} = ${schema.watchedHistory.mediaFileId} WHERE ${schema.watchedHistory.profileId} = ${sql.placeholder("profileId")} AND ${schema.mediaFiles.metadataId} = ${sql.placeholder("metadataId")})`.mapWith(
					Number,
				),
		})
		.from(sql`(SELECT 1)`)
		.prepare();
});

/**
 * Details-view source data of one title in one statement: full media-file rows,
 * the profile's progress (newest first), full season rows in season order, the
 * projected episode rows in season/episode order and the profile's watched flag
 * (the same watched-history join as the standalone probe) — replacing the five
 * separate reads the details view ran for these sections. A missing profile
 * binds the empty id, which matches no progress or history row.
 */
export async function findMetadataDetailsData(metadataId: string, profileId: string | undefined) {
	const client = databaseFactory.getClient();
	const [details] = await preparedDetailsData(client).execute({ metadataId, profileId: profileId ?? "" });
	if (!details) return { mediaFiles: [], progressRows: [], seasons: [], episodes: [], isWatched: false };

	return {
		mediaFiles: parseJsonRelationArray<DetailsMediaFileRow>(details.mediaFiles, detailsMediaFileKeys, detailsMediaFileRevive),
		progressRows: parseJsonRelationArray<SmartPlayProgressRow>(details.progressRows, progressKeys, progressRevive),
		seasons: parseJsonRelationArray<DetailsSeasonRow>(details.seasons, detailsSeasonKeys, detailsSeasonRevive),
		episodes: parseJsonRelationArray<DetailsEpisodeRow>(details.episodes, detailsEpisodeKeys, detailsEpisodeRevive),
		isWatched: Boolean(details.isWatched),
	};
}

export async function findSmartPlayData(metadataId: string, profileId: string) {
	const data = await findPlaybackProgressAndSmartPlayData(metadataId, profileId);
	if (!data) return null;

	return {
		metadata: data.metadata,
		mediaFiles: data.mediaFiles,
		progress: data.progressRows,
		seasons: data.seasons,
		episodes: data.episodes.filter((ep) => ep.episodeType === "regular"),
	};
}

/**
 * Batched smart-play source data for a card grid (bounded id list: ≤50 for smart
 * play, ≤500 for watch statuses): one
 * statement for media files, progress, title rows, (for series) seasons +
 * episodes and the profile's watchlist flags. Replaces the per-id
 * `findSmartPlayData` fan-out and the separate watchlist read.
 */
export async function findSmartPlayBatchData(metadataIds: readonly string[], profileId: string) {
	if (metadataIds.length === 0) return [];

	const client = databaseFactory.getClient();
	const ids = [...metadataIds];
	const [smartPlay] = await preparedSmartPlayBatchData(client).execute({ ids: JSON.stringify(ids), profileId });

	let metadataRows: SmartPlayBatchMetadataRow[] = [];
	let mediaFiles: SmartPlayBatchMediaFile[] = [];
	let progressRows: SmartPlayBatchProgressRow[] = [];
	let seasons: SeasonRow[] = [];
	let episodes: EpisodeRow[] = [];
	let watchlistedEntries: SmartPlayWatchlistRow[] = [];
	if (smartPlay) {
		metadataRows = parseJsonRelationArray<SmartPlayBatchMetadataRow>(smartPlay.metadataRows, batchMetadataKeys, noRevive);
		mediaFiles = parseJsonRelationArray<SmartPlayBatchMediaFile>(smartPlay.mediaFiles, batchMediaFileKeys, mediaFileRevive);
		progressRows = parseJsonRelationArray<SmartPlayBatchProgressRow>(smartPlay.progressRows, batchProgressKeys, progressRevive);
		seasons = parseJsonRelationArray<SeasonRow>(smartPlay.seasons, seasonKeys, noRevive);
		episodes = parseJsonRelationArray<EpisodeRow>(smartPlay.episodes, episodeKeys, noRevive);
		watchlistedEntries = parseJsonRelationArray<SmartPlayWatchlistRow>(smartPlay.watchlistedIds ?? "[]", watchlistKeys, noRevive);
	}

	const metadataById = toMap(metadataRows, (row) => row.id);
	const watchlistedIds = new Set(unique(watchlistedEntries, (entry) => entry.metadataId));

	const mediaFilesByMetadataId = groupBy(mediaFiles, (file) => file.metadataId);
	const progressByMetadataId = groupBy(progressRows, (progress) => progress.metadataId);
	const seasonMetadataId = toMap(
		seasons,
		(season) => season.id,
		(season) => season.metadataId,
	);
	// Grouped once: scanning the whole list per metadata id was quadratic in
	// the batch size.
	const seasonsByMetadataId = groupBy(seasons, (season) => season.metadataId);
	// Specials stay in the batch data so smart play can apply each series'
	// profile-scoped policy; progress totals still ignore them.
	const episodesByMetadataId = groupBy(episodes, (episode) => seasonMetadataId.get(episode.seasonId));

	return ids.map((metadataId) => {
		const inWatchlist = watchlistedIds.has(metadataId);
		const metadata = metadataById.get(metadataId);
		if (!metadata) return { metadataId, data: null, inWatchlist };

		return {
			metadataId,
			inWatchlist,
			data: {
				metadata: {
					type: metadata.type,
					numberingMode: metadata.numberingMode,
					title: metadata.title,
					releaseDate: metadata.releaseDate,
				},
				mediaFiles: mediaFilesByMetadataId.get(metadataId) ?? [],
				progressRows: progressByMetadataId.get(metadataId) ?? [],
				seasons: seasonsByMetadataId.get(metadataId) ?? [],
				episodes: episodesByMetadataId.get(metadataId) ?? [],
			},
		};
	});
}

/**
 * Batched watch-status aggregates for a card grid (bounded id list, ≤500):
 * one row per requested id, in request order, from one statement. A missing
 * title row reads as `type: null`, like the full batch's `data: null`.
 */
export async function findWatchStatusBatchData(metadataIds: readonly string[], profileId: string): Promise<WatchStatusBatchRow[]> {
	if (metadataIds.length === 0) return [];

	const client = databaseFactory.getClient();
	const ids = [...metadataIds];
	const [watchStatus] = await preparedWatchStatusBatchData(client).execute({
		ids: JSON.stringify(ids),
		profileId,
		threshold: systemSettingsStore.get("playback.completionThreshold"),
	});

	if (!watchStatus)
		return ids.map((metadataId) => ({
			metadataId,
			type: null,
			totalPlayable: 0,
			completedEpisodes: 0,
			progressEpisodes: 0,
			moviePosition: null,
			movieDuration: null,
			movieCompleted: null,
		}));

	return parseJsonRelationArray<WatchStatusBatchRow>(watchStatus.rows, watchStatusKeys, noRevive);
}
