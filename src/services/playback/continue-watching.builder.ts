import type {
	ContinueWatchingItem,
	ContinueWatchingSortBy,
	ContinueWatchingSorting,
	ContinueWatchingSortOrder,
} from "@reelvault/sdk/common";
import type { EpisodeOrdering, SpecialsPolicy } from "@/config/playback-rules.config";
import type { ContinueWatchingData } from "@/modules/streaming/streaming.types";
import { computeProgressPercent } from "@/modules/streaming/utils/playback-position.utils";
import { groupBy, toMap } from "@/utils/array.utils";
import { clamp } from "@/utils/math.utils";
import { orderEpisodes, resolveEpisodeOrdering } from "./episode-order.resolver";
import { isProgressCompleted, latestProgressByEpisode } from "./progress.utils";
import { findMostRecentProgress, selectPreferredMediaFile } from "./smart-play.resolver";
import { nextUpEpisodes, resolveSpecialsPolicy } from "./specials.policy";

/** SDK optional fields do not include `undefined`; callers pass parsed query values that may be absent. */
export type LooseOptional<T> = { [K in keyof T]?: T[K] | undefined };

/** Builder's own maximum page size; a rating filter over-fetches to this before the client-facing slice. */
export const CONTINUE_WATCHING_PROBE_LIMIT = 50;

export interface ContinueWatchingOptions {
	sort?: LooseOptional<ContinueWatchingSorting> | undefined;
	pinnedIds?: readonly string[] | undefined;
	includeDismissed?: boolean | undefined;
	specialsPolicies?: Readonly<Record<string, SpecialsPolicy>> | undefined;
	episodeOrders?: Readonly<Record<string, EpisodeOrdering>> | undefined;
	/** Resolved from the active profile before building; excluded titles never reach sorting or slicing. */
	ratingFilter?: ((metadataId: string) => boolean) | undefined;
}

type ContinueCandidate = ContinueWatchingItem & { updatedAt: Date; addedAt: number };

type ProgressRow = ContinueWatchingData["progressRows"][0];
type MetadataRow = ContinueWatchingData["metadataList"][0];
type EpisodeRow = ContinueWatchingData["episodes"][0];
type SeasonRow = ContinueWatchingData["seasons"][0];
type MediaFileRow = ContinueWatchingData["mediaFiles"][0];

interface CandidateContext {
	backdropId: string | null;
	backdropUpdatedAt: Date | null;
	addedAt: number;
	pinned: boolean;
}

/** Case-insensitive text order that does not depend on the server's locale. */
function compareText(left: string, right: string): -1 | 0 | 1 {
	const a = left.toLowerCase();
	const b = right.toLowerCase();
	if (a < b) return -1;
	if (a > b) return 1;

	return 0;
}

function resolveSortOrder(sort: LooseOptional<ContinueWatchingSorting>): ContinueWatchingSortOrder {
	if (sort.sortOrder) return sort.sortOrder;

	return sort.sortBy === "title" ? "asc" : "desc";
}

/** Pinned titles always lead; within a pin group the chosen key and direction apply, with the id as a unique tiebreaker. */
function compareCandidates(a: ContinueCandidate, b: ContinueCandidate, sortBy: ContinueWatchingSortBy, direction: number): number {
	if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;

	let comparison = 0;
	if (sortBy === "title") comparison = compareText(a.metadata.title, b.metadata.title);
	else if (sortBy === "addedAt") comparison = a.addedAt - b.addedAt;
	else comparison = a.updatedAt.getTime() - b.updatedAt.getTime();
	if (comparison !== 0) return comparison * direction;

	const leftId = a.metadata.id;
	const rightId = b.metadata.id;
	if (leftId < rightId) return -1;
	if (leftId > rightId) return 1;

	return 0;
}

function movieCandidate(
	meta: MetadataRow,
	movieProgress: ProgressRow | undefined,
	minPositionSeconds: number,
	ctx: CandidateContext,
): ContinueCandidate | null {
	if (!movieProgress || isProgressCompleted(movieProgress) || movieProgress.position < minPositionSeconds) return null;

	return {
		mediaFileId: movieProgress.mediaFileId,
		metadata: { id: meta.id, title: meta.title, type: "movie" },
		backdropId: ctx.backdropId,
		backdropUpdatedAt: ctx.backdropUpdatedAt,
		addedAt: ctx.addedAt,
		pinned: ctx.pinned,
		episode: null,
		position: movieProgress.position,
		duration: movieProgress.duration,
		progressPercent: computeProgressPercent(movieProgress.position, movieProgress.duration),
		audioStreamIndex: movieProgress.audioStreamIndex,
		subtitleId: movieProgress.subtitleId,
		updatedAt: movieProgress.updatedAt,
	};
}

function tvCandidate(
	meta: MetadataRow,
	progress: ProgressRow,
	episode: EpisodeRow,
	season: SeasonRow | undefined,
	ctx: CandidateContext,
): ContinueCandidate {
	return {
		mediaFileId: progress.mediaFileId,
		metadata: { id: meta.id, title: meta.title, type: "tv_show" },
		backdropId: ctx.backdropId,
		backdropUpdatedAt: ctx.backdropUpdatedAt,
		addedAt: ctx.addedAt,
		pinned: ctx.pinned,
		episode: season
			? {
					title: episode.title,
					episodeNumber: episode.episodeNumber,
					seasonNumber: season.seasonNumber,
					absoluteNumber: episode.absoluteNumber ?? null,
				}
			: null,
		position: progress.position,
		duration: progress.duration,
		progressPercent: computeProgressPercent(progress.position, progress.duration),
		audioStreamIndex: progress.audioStreamIndex,
		subtitleId: progress.subtitleId,
		updatedAt: progress.updatedAt,
	};
}

function nextEpisodeCandidate(
	meta: MetadataRow,
	next: { episode: EpisodeRow; file: MediaFileRow; season: SeasonRow | undefined },
	activeProgress: ProgressRow,
	episodeProgressMap: ReadonlyMap<string, ProgressRow>,
	ctx: CandidateContext,
): ContinueCandidate | null {
	const { episode: nextEp, file: nextPreferredFile, season: nextSeason } = next;
	const nextProgress = episodeProgressMap.get(nextEp.id);
	const hasNewerProgress = nextProgress && nextProgress.updatedAt.getTime() > activeProgress.updatedAt.getTime();
	if (hasNewerProgress) return null;

	return {
		mediaFileId: nextPreferredFile.id,
		metadata: { id: meta.id, title: meta.title, type: "tv_show" },
		backdropId: ctx.backdropId,
		backdropUpdatedAt: ctx.backdropUpdatedAt,
		addedAt: ctx.addedAt,
		pinned: ctx.pinned,
		episode: nextSeason
			? {
					title: nextEp.title,
					episodeNumber: nextEp.episodeNumber,
					seasonNumber: nextSeason.seasonNumber,
					absoluteNumber: nextEp.absoluteNumber ?? null,
				}
			: null,
		position: 0,
		duration: nextPreferredFile.duration ?? 0,
		progressPercent: 0,
		updatedAt: activeProgress.updatedAt,
	};
}

/** An episode without progress is unfinished; otherwise its latest progress row decides. */
function isEpisodeFinished(episodeProgressMap: ReadonlyMap<string, ProgressRow>, episodeId: string): boolean {
	const progress = episodeProgressMap.get(episodeId);

	return progress !== undefined && isProgressCompleted(progress);
}

interface TvCandidateIndexes {
	mediaFilesByMetadataId: Map<string, MediaFileRow[]>;
	seasonsByMetadataId: Map<string, SeasonRow[]>;
	episodesBySeasonId: Map<string, EpisodeRow[]>;
	seasonById: Map<string, SeasonRow>;
	episodeProgressMap: ReadonlyMap<string, ProgressRow>;
	specialsPolicies: Readonly<Record<string, SpecialsPolicy>>;
	episodeOrders: Readonly<Record<string, EpisodeOrdering>>;
}

function buildTvCandidate(
	meta: MetadataRow,
	metadataId: string,
	indexes: TvCandidateIndexes,
	minPositionSeconds: number,
	ctx: CandidateContext,
): ContinueCandidate | null {
	const {
		mediaFilesByMetadataId,
		seasonsByMetadataId,
		episodesBySeasonId,
		seasonById,
		episodeProgressMap,
		specialsPolicies,
		episodeOrders,
	} = indexes;
	const metaFiles = mediaFilesByMetadataId.get(metadataId) ?? [];
	const metaSeasons = seasonsByMetadataId.get(metadataId) ?? [];
	const metaEpisodes = nextUpEpisodes(
		metaSeasons.flatMap((s) => episodesBySeasonId.get(s.id) ?? []),
		resolveSpecialsPolicy(specialsPolicies, metadataId),
	);
	const filesByEpisodeId = groupBy(metaFiles, (file) => file.episodeId);

	const playableEpisodes = orderEpisodes(
		metaEpisodes
			.filter((ep) => filesByEpisodeId.has(ep.id))
			.map((ep) => ({ ...ep, seasonNumber: seasonById.get(ep.seasonId)?.seasonNumber ?? 0 })),
		resolveEpisodeOrdering(episodeOrders, metadataId, meta.numberingMode),
	);

	if (playableEpisodes.length === 0) return null;

	const active = findMostRecentProgress(playableEpisodes, episodeProgressMap);
	if (!active) return null;

	const activeEpisode = active.episode;
	const activeProgress = active.progress;

	const activeSeason = seasonById.get(activeEpisode.seasonId);

	if (!isProgressCompleted(activeProgress) && activeProgress.position >= minPositionSeconds) {
		return tvCandidate(meta, activeProgress, activeEpisode, activeSeason, ctx);
	}

	if (isProgressCompleted(activeProgress)) {
		// Finished episodes are never offered: a series watched out of order, or entirely, yields no candidate.
		const activeIndex = playableEpisodes.indexOf(activeEpisode);
		const nextEp = playableEpisodes.slice(activeIndex + 1).find((episode) => !isEpisodeFinished(episodeProgressMap, episode.id));
		if (!nextEp) return null;

		const nextSeason = seasonById.get(nextEp.seasonId);
		const nextEpFiles = filesByEpisodeId.get(nextEp.id) ?? [];
		const nextPreferredFile = selectPreferredMediaFile(nextEpFiles);

		if (nextPreferredFile) {
			return nextEpisodeCandidate(
				meta,
				{ episode: nextEp, file: nextPreferredFile, season: nextSeason },
				activeProgress,
				episodeProgressMap,
				ctx,
			);
		}

		return null;
	}

	// Advancing to the next episode writes a low-position row for it. Keep the
	// show visible when the episode right before it was finished.
	const previousEpisode = playableEpisodes[playableEpisodes.indexOf(activeEpisode) - 1];
	const previousProgress = previousEpisode ? episodeProgressMap.get(previousEpisode.id) : undefined;
	if (previousProgress && isProgressCompleted(previousProgress)) {
		return tvCandidate(meta, activeProgress, activeEpisode, activeSeason, ctx);
	}

	return null;
}

/** Latest dismissal time per title (a dismissal stamps every progress row of the title). */
function latestDismissals(progressRows: ContinueWatchingData["progressRows"]): Map<string, number> {
	const latest = new Map<string, number>();
	for (const row of progressRows) {
		if (!row.dismissedAt) continue;

		latest.set(row.metadataId, Math.max(latest.get(row.metadataId) ?? 0, row.dismissedAt.getTime()));
	}

	return latest;
}

/** A dismissed title stays hidden until progress is written after the dismissal; the stamp is exposed as ISO text. */
function dismissalStamp(candidate: ContinueCandidate, dismissedAtByMetadataId: ReadonlyMap<string, number>): string | undefined {
	const dismissedAt = dismissedAtByMetadataId.get(candidate.metadata.id);
	if (dismissedAt === undefined || candidate.updatedAt.getTime() > dismissedAt) return undefined;

	return new Date(dismissedAt).toISOString();
}

/** Paused titles join the list only when asked, and then carry their ISO dismissal stamp. */
function selectCandidates(
	candidates: ContinueCandidate[],
	dismissedAtByMetadataId: ReadonlyMap<string, number>,
	includeDismissed: boolean,
): ContinueCandidate[] {
	let selected: ContinueCandidate[];
	if (includeDismissed) selected = [...candidates];
	else selected = candidates.filter((candidate) => dismissalStamp(candidate, dismissedAtByMetadataId) === undefined);

	for (const candidate of selected) {
		const stamp = dismissalStamp(candidate, dismissedAtByMetadataId);
		if (stamp !== undefined) candidate.dismissedAt = stamp;
	}

	return selected;
}

function visibleMetadataList(
	metadataList: ContinueWatchingData["metadataList"],
	ratingFilter: ContinueWatchingOptions["ratingFilter"],
): ContinueWatchingData["metadataList"] {
	return ratingFilter ? metadataList.filter((m) => ratingFilter(m.id)) : metadataList;
}

export function buildContinueWatching(
	data: ContinueWatchingData,
	limit: number,
	minPositionSeconds = 0,
	options: ContinueWatchingOptions = {},
): ContinueWatchingItem[] {
	const { progressRows, metadataList, mediaFiles, seasons, episodes, backdrops } = data;
	const { sort, pinnedIds, includeDismissed = false, specialsPolicies = {}, episodeOrders = {}, ratingFilter } = options;

	if (progressRows.length === 0) {
		return [];
	}

	const backdropByMetadataId = toMap(
		backdrops,
		(b) => b.metadataId,
		(b) => ({ imageId: b.imageId, updatedAt: b.imageUpdatedAt }),
	);
	const metadataById = toMap(visibleMetadataList(metadataList, ratingFilter), (m) => m.id);
	const seasonById = toMap(seasons, (s) => s.id);

	const progressByMetadataId = groupBy(progressRows, (row) => row.metadataId);
	const mediaFilesByMetadataId = groupBy(mediaFiles, (file) => file.metadataId);
	const seasonsByMetadataId = groupBy(seasons, (s) => s.metadataId);
	const episodesBySeasonId = groupBy(episodes, (ep) => ep.seasonId);

	const episodeProgressMap = latestProgressByEpisode(progressRows);

	const dismissedAtByMetadataId = latestDismissals(progressRows);
	const pinned = new Set(pinnedIds ?? []);
	const candidates: ContinueCandidate[] = [];

	for (const [metadataId, mProgressRows] of progressByMetadataId) {
		const meta = metadataById.get(metadataId);
		if (!meta) continue;

		const backdrop = backdropByMetadataId.get(metadataId) ?? null;
		const ctx: CandidateContext = {
			backdropId: backdrop?.imageId ?? null,
			backdropUpdatedAt: backdrop?.updatedAt ?? null,
			addedAt: meta.addedAt?.getTime() ?? 0,
			pinned: pinned.has(metadataId),
		};

		if (meta.type === "movie") {
			const movieProgress = mProgressRows.find((p) => p.movieId !== null) ?? mProgressRows[0];
			const candidate = movieCandidate(meta, movieProgress, minPositionSeconds, ctx);
			if (candidate) candidates.push(candidate);

			continue;
		}

		const tvCandidateResult = buildTvCandidate(
			meta,
			metadataId,
			{ mediaFilesByMetadataId, seasonsByMetadataId, episodesBySeasonId, seasonById, episodeProgressMap, specialsPolicies, episodeOrders },
			minPositionSeconds,
			ctx,
		);
		if (tvCandidateResult) candidates.push(tvCandidateResult);
	}

	const selected = selectCandidates(candidates, dismissedAtByMetadataId, includeDismissed);
	const sortBy = sort?.sortBy ?? "lastWatched";
	const direction = resolveSortOrder(sort ?? {}) === "asc" ? 1 : -1;
	selected.sort((a, b) => compareCandidates(a, b, sortBy, direction));

	const clampedLimit = clamp(limit, 1, CONTINUE_WATCHING_PROBE_LIMIT);

	return selected.slice(0, clampedLimit).map(({ updatedAt: _, addedAt: __, ...item }) => item);
}
