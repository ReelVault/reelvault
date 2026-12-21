import type { MetadataPlaybackProgress, PlaybackProgressItem } from "@reelvault/sdk/common";

import {
	DEFAULT_NEXT_UP_RULES,
	DEFAULT_SPECIALS_POLICY,
	defaultOrderingFor,
	type EpisodeOrdering,
	type SpecialsPolicy,
} from "@/config/playback-rules.config";
import type {
	PlaybackProgressComputeData,
	SmartPlay,
	SmartPlayComputeData,
	SmartPlayOptions,
	SmartPlaySuggestion,
} from "@/modules/streaming/streaming.types";
import { orderEpisodes } from "@/services/playback/queue/episode-order.resolver";
import { isNextUpRejected, selectNextUpProgress } from "@/services/playback/queue/next-up-rules.policy";
import {
	selectMovieSmartPlay,
	selectNextEpisodeFileFromOrdered,
	selectNextEpisodeFileInSeries,
	selectOrderedGroupedEpisodeSmartPlay,
	smartPlayDisplayForFile,
	withSmartPlayDisplay,
} from "@/services/playback/smart-play/smart-play.resolver";
import { countSpecials, isSpecialEpisode, nextUpEpisodes } from "@/services/playback/smart-play/specials.policy";
import { groupBy, toMap } from "@/utils/array/array.utils";

import { getPlaybackItemStatus } from "./playback-status.utils";

type ProgressByMediaFile = Map<string, PlaybackProgressItem>;

/** Saved progress for the given media files, skipping files that have none. */
function collectProgressItems(fileIds: Iterable<string>, progressByMediaFileId: ProgressByMediaFile): PlaybackProgressItem[] {
	const items: PlaybackProgressItem[] = [];
	for (const id of fileIds) {
		const item = progressByMediaFileId.get(id);
		if (item) items.push(item);
	}

	return items;
}

function seriesProgress(
	mediaFiles: PlaybackProgressComputeData["mediaFiles"],
	episodes: PlaybackProgressComputeData["episodes"],
	progressByMediaFileId: ProgressByMediaFile,
): Omit<MetadataPlaybackProgress, "fileProgress"> {
	const mediaFilesByEpisodeId = groupBy(
		mediaFiles,
		(mediaFile) => mediaFile.episodeId,
		(mediaFile) => mediaFile.id,
	);

	const episodeStatuses: MetadataPlaybackProgress["episodes"] = {};
	for (const episode of episodes) {
		const progress = collectProgressItems(mediaFilesByEpisodeId.get(episode.id) ?? [], progressByMediaFileId);
		episodeStatuses[episode.id] = getPlaybackItemStatus(progress);
	}

	let completedEpisodes = 0;
	let totalPlayable = 0;
	let hasProgress = false;
	for (const episode of episodes) {
		if (!(isRegularEpisode(episode) && mediaFilesByEpisodeId.has(episode.id))) continue;

		totalPlayable++;
		const st = episodeStatuses[episode.id]?.status;
		if (st === "watched") completedEpisodes++;

		if (st === "in_progress" || st === "watched") hasProgress = true;
	}

	let status: "in_progress" | "unwatched" | "watched";
	if (totalPlayable > 0 && completedEpisodes === totalPlayable) status = "watched";
	else if (hasProgress) status = "in_progress";
	else status = "unwatched";

	return {
		status,
		progress: null,
		resumePositionSeconds: null,
		completedEpisodes,
		totalEpisodes: totalPlayable,
		episodes: episodeStatuses,
	};
}

/**
 * Saved progress keyed by media file, with the row's timestamp as an ISO string.
 * The row itself is left untouched: the overview path feeds the same rows to the
 * smart-play computation after this one, and that reads `updatedAt` as a Date.
 */
function progressByMediaFileIdOf(progressRows: PlaybackProgressComputeData["progressRows"]): ProgressByMediaFile {
	const progressByMediaFileId: ProgressByMediaFile = new Map();
	for (const progress of progressRows) {
		progressByMediaFileId.set(progress.mediaFileId, {
			...progress,
			duration: progress.duration ?? 0,
			updatedAt: progress.updatedAt.toISOString(),
		});
	}

	return progressByMediaFileId;
}

/**
 * Per-file playback status keyed by mediaFileId — clients index into it
 * instead of re-deriving "which saved progress belongs to which file".
 */
function buildFileProgress(progressByMediaFileId: ProgressByMediaFile): MetadataPlaybackProgress["fileProgress"] {
	const fileProgress: MetadataPlaybackProgress["fileProgress"] = {};
	const itemSlot: PlaybackProgressItem[] = [];
	for (const [fileId, progress] of progressByMediaFileId) {
		itemSlot[0] = progress;
		fileProgress[fileId] = getPlaybackItemStatus(itemSlot);
	}

	return fileProgress;
}

export function computePlaybackProgress(data: PlaybackProgressComputeData): MetadataPlaybackProgress {
	const { metadata, mediaFiles, episodes } = data;
	const progressByMediaFileId = progressByMediaFileIdOf(data.progressRows);
	const fileProgress = buildFileProgress(progressByMediaFileId);

	if (metadata.type === "movie") {
		const movieFileIds = mediaFiles.filter((mf) => mf.movieId !== null).map((mf) => mf.id);

		return {
			...getPlaybackItemStatus(collectProgressItems(movieFileIds, progressByMediaFileId)),
			fileProgress,
			completedEpisodes: 0,
			totalEpisodes: 0,
			episodes: {},
		};
	}

	return { ...seriesProgress(mediaFiles, episodes, progressByMediaFileId), fileProgress };
}

/**
 * The core aggregate without the `fileProgress` fragment: the playback-progress
 * route prunes that fragment unless `include=fileProgress` was asked for, so
 * its default read builds only the title status and counts the response
 * carries. Every other value is the full aggregate's, computed the same way.
 */
export function computeCoreProgress(data: PlaybackProgressComputeData): Omit<MetadataPlaybackProgress, "fileProgress"> {
	const { metadata, mediaFiles, episodes } = data;
	const progressByMediaFileId = progressByMediaFileIdOf(data.progressRows);

	if (metadata.type === "movie") {
		const movieFileIds = mediaFiles.filter((mf) => mf.movieId !== null).map((mf) => mf.id);

		return {
			...getPlaybackItemStatus(collectProgressItems(movieFileIds, progressByMediaFileId)),
			completedEpisodes: 0,
			totalEpisodes: 0,
			episodes: {},
		};
	}

	return seriesProgress(mediaFiles, episodes, progressByMediaFileId);
}

/** Specials and other non-regular episodes are left out of progress totals and the smart-play order. */
function isRegularEpisode(episode: { episodeType?: string | null | undefined }): boolean {
	return (episode.episodeType ?? "regular") === "regular";
}

/** The policy, rules, ordering and specials count a smart-play computation runs under. */
function resolveSmartPlayInputs(data: SmartPlayComputeData, options: SmartPlayOptions) {
	return {
		policy: options.specialsPolicy ?? DEFAULT_SPECIALS_POLICY,
		rules: options.nextUpRules ?? DEFAULT_NEXT_UP_RULES,
		ordering: options.episodeOrder ?? defaultOrderingFor(data.metadata.numberingMode ?? null),
		specialsCount: countSpecials(data.episodes),
	};
}

export function computeSmartPlay(data: SmartPlayComputeData, options: SmartPlayOptions = {}): SmartPlay {
	const { metadata, mediaFiles, progressRows, seasons = [], episodes } = data;
	const { policy, rules, ordering, specialsCount } = resolveSmartPlayInputs(data, options);
	if (options.metadataId && metadata.type === "tv_show" && isNextUpRejected(rules, options.metadataId)) {
		return { suggestion: null, specialsCount };
	}

	if (metadata.type === "movie") {
		const movieMediaFiles = mediaFiles.filter((mf) => mf.movieId !== null);

		return { suggestion: labelledSuggestion(data, selectMovieSmartPlay(movieMediaFiles, progressRows[0])), specialsCount };
	}

	if (!seasons[0]) {
		return { suggestion: null, specialsCount };
	}

	const prepared = prepareEpisodeSmartInput(episodes, seasons, policy, ordering);
	const filesByEpisode = groupBy(mediaFiles, (mediaFile) => mediaFile.episodeId);
	const suggestion = selectEpisodeSmartPlay(prepared, filesByEpisode, data, options);

	return { suggestion: labelledSuggestion(data, suggestion), specialsCount };
}

/** One suggestion with its display fields, or null when there is none. */
function labelledSuggestion(data: SmartPlayComputeData, suggestion: SmartPlaySuggestion | undefined): SmartPlaySuggestion | null {
	if (!suggestion) return null;

	return withSmartPlayDisplay(
		suggestion,
		smartPlayDisplayForFile(suggestion.mediaFileId, {
			seriesTitle: data.metadata.title,
			releaseDate: data.metadata.releaseDate,
			seasons: data.seasons,
			episodes: data.episodes,
			mediaFiles: data.mediaFiles,
		}),
	);
}

/** Smart-play suggestion over prepared episodes, applying the Next Up rules to the saved progress. */
function selectEpisodeSmartPlay(
	prepared: PreparedEpisodeInput,
	filesByEpisode: ReadonlyMap<string, ReadonlyArray<SmartPlayComputeData["mediaFiles"][number]>>,
	data: SmartPlayComputeData,
	options: SmartPlayOptions,
): SmartPlaySuggestion | undefined {
	const { progressRows } = data;
	const rules = options.nextUpRules ?? DEFAULT_NEXT_UP_RULES;

	const everWatchedIds = new Set<string>();
	for (const item of progressRows) {
		if (item.completed && item.episodeId) everWatchedIds.add(item.episodeId);
	}

	const allEpisodesWatched = prepared.ordered.length > 0 && prepared.ordered.every((episode) => everWatchedIds.has(episode.id));
	const nextUpProgress = selectNextUpProgress({
		rules,
		metadataId: options.metadataId ?? "",
		now: options.now ?? new Date(),
		progressRows,
		allEpisodesWatched,
	});
	const watchedEpisodeIds = new Set<string>();
	for (const item of nextUpProgress) {
		if (item.completed && item.episodeId) watchedEpisodeIds.add(item.episodeId);
	}

	return selectOrderedGroupedEpisodeSmartPlay(prepared.ordered, filesByEpisode, watchedEpisodeIds, nextUpProgress);
}

/** Source data carrying both the progress and the smart-play slices. */
export type PlaybackOverviewComputeData = SmartPlayComputeData & PlaybackProgressComputeData;

/** Smart-play options plus the episode the caller is showing, for its follow-up. */
export interface PlaybackOverviewOptions extends SmartPlayOptions {
	currentEpisode?: { id: string; seasonId: string } | undefined;
}

/**
 * Progress, smart play and the episode after `currentEpisode` over one shared
 * preparation: the media files are grouped by episode once and the smart-play
 * ordering is reused for the follow-up whenever it is the order the follow-up
 * itself would use (see {@link prepareEpisodeSmartInput}); otherwise the
 * follow-up keeps its own actual-season ordering. Returned fields are exactly
 * the three separate computations'.
 */
export function computePlaybackOverview(
	data: PlaybackOverviewComputeData,
	options: PlaybackOverviewOptions = {},
): { progress: MetadataPlaybackProgress; smartPlay: SmartPlay; nextEpisode: SmartPlaySuggestion | null } {
	const { metadata, mediaFiles, seasons = [], episodes } = data;
	const { policy, rules, ordering, specialsCount } = resolveSmartPlayInputs(data, options);
	const progress = computePlaybackProgress(data);

	let smartPlay: SmartPlay;
	let prepared: PreparedEpisodeInput | undefined;
	let filesByEpisode: Map<string, Array<SmartPlayComputeData["mediaFiles"][number]>> | undefined;
	if (metadata.type === "movie") {
		smartPlay = computeSmartPlay(data, options);
	} else if ((metadata.type === "tv_show" && options.metadataId && isNextUpRejected(rules, options.metadataId)) || !seasons[0]) {
		smartPlay = { suggestion: null, specialsCount };
	} else {
		prepared = prepareEpisodeSmartInput(episodes, seasons, policy, ordering);
		filesByEpisode = groupBy(mediaFiles, (mediaFile) => mediaFile.episodeId);
		smartPlay = { suggestion: labelledSuggestion(data, selectEpisodeSmartPlay(prepared, filesByEpisode, data, options)), specialsCount };
	}

	let nextEpisode: SmartPlaySuggestion | null = null;
	const { currentEpisode } = options;
	if (currentEpisode && !(options.metadataId && isNextUpRejected(rules, options.metadataId))) {
		prepared ??= prepareEpisodeSmartInput(episodes, seasons, policy, ordering);
		filesByEpisode ??= groupBy(mediaFiles, (mediaFile) => mediaFile.episodeId);
		let nextFileId: string | null;
		if (prepared.matchesNextOrder) {
			nextFileId = selectNextEpisodeFileFromOrdered(prepared.ordered, filesByEpisode, currentEpisode);
		} else {
			nextFileId = selectNextEpisodeAfterActualOrder(data, currentEpisode, policy, ordering);
		}
		nextEpisode = labelledSuggestion(data, nextFileId ? { type: "next_episode", mediaFileId: nextFileId } : undefined);
	}

	return { progress, smartPlay, nextEpisode };
}

/**
 * The follow-up in actual-season order, for data whose smart-play order is not
 * that order. Episodes without a season cannot be in it, and an unnumbered
 * episode compares as episode 0 there, exactly as the ordering reads it.
 */
function selectNextEpisodeAfterActualOrder(
	data: SmartPlayComputeData,
	current: { id: string; seasonId: string },
	policy: SpecialsPolicy,
	ordering: EpisodeOrdering,
): string | null {
	const source: Array<{ id: string; seasonId: string; episodeNumber: number; absoluteNumber: number | null }> = [];
	for (const episode of nextUpEpisodes(data.episodes, policy)) {
		if (!episode.seasonId) continue;

		source.push({
			id: episode.id,
			seasonId: episode.seasonId,
			episodeNumber: episode.episodeNumber ?? 0,
			absoluteNumber: episode.absoluteNumber ?? null,
		});
	}

	return selectNextEpisodeFileInSeries(source, data.seasons ?? [], data.mediaFiles, current, ordering);
}

interface SmartEpisodeInput {
	id: string;
	seasonId: string;
	seasonNumber: number;
	episodeNumber: number;
	absoluteNumber: number | null;
}

interface PreparedEpisodeInput {
	ordered: SmartEpisodeInput[];
	/** Whether `ordered` is also the follow-up's actual-season order over the same episodes. */
	matchesNextOrder: boolean;
}

/**
 * Episodes in smart-play order: specials enter as season 0 only under that
 * policy. `matchesNextOrder` is false exactly when this list differs from the
 * follow-up's list (actual season numbers, episodes kept by season membership
 * rather than by number): a kept episode whose season is unknown here sorts
 * last but is no part of the follow-up, an unnumbered episode in a known
 * season is skipped here but follows there, and a special remapped to season
 * 0 keeps its actual season number there.
 */
function prepareEpisodeSmartInput(
	episodes: SmartPlayComputeData["episodes"],
	seasons: NonNullable<SmartPlayComputeData["seasons"]>,
	policy: SpecialsPolicy,
	ordering: EpisodeOrdering,
): PreparedEpisodeInput {
	const seasonNumberById = toMap(
		seasons,
		(season) => season.id,
		(season) => season.seasonNumber,
	);
	let specialIds: Set<string> | undefined;
	if (policy === "seasonZero") {
		specialIds = new Set(episodes.filter((episode) => isSpecialEpisode(episode)).map((episode) => episode.id));
	}

	let matchesNextOrder = true;
	const input: SmartEpisodeInput[] = [];
	for (const episode of nextUpEpisodes(episodes, policy)) {
		const actualSeasonNumber = episode.seasonId ? seasonNumberById.get(episode.seasonId) : undefined;
		if (!episode.seasonId || episode.episodeNumber === undefined) {
			if (actualSeasonNumber !== undefined) matchesNextOrder = false;
			continue;
		}

		if (actualSeasonNumber === undefined) matchesNextOrder = false;
		let seasonNumber = actualSeasonNumber ?? Number.MAX_SAFE_INTEGER;
		if (specialIds?.has(episode.id)) {
			if (actualSeasonNumber !== 0) matchesNextOrder = false;
			seasonNumber = 0;
		}
		input.push({
			id: episode.id,
			seasonId: episode.seasonId,
			seasonNumber,
			episodeNumber: episode.episodeNumber,
			absoluteNumber: episode.absoluteNumber ?? null,
		});
	}

	return { ordered: orderEpisodes(input, ordering), matchesNextOrder };
}
