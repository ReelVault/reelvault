import { DEFAULT_EPISODE_ORDERING, type EpisodeOrdering } from "@/config/playback-rules.config";
import type { SmartPlaySuggestion } from "@/modules/streaming/streaming.types";
import { isProgressCompleted, latestProgressByEpisode } from "@/services/playback/progress/progress.utils";
import { orderEpisodes } from "@/services/playback/queue/episode-order.resolver";
import { groupBy, toMap } from "@/utils/array/array.utils";
import { extractYear } from "@/utils/media/media-match/normalize.utils";
import { isNullish } from "@/utils/types/type.utils";

/** Optional display fields a client can use to label a smart-play suggestion. */
export interface SmartPlayDisplay {
	seasonNumber?: number | undefined;
	episodeNumber?: number | undefined;
	episodeTitle?: string | undefined;
	seriesTitle?: string | undefined;
	year?: number | undefined;
}

/** Title and episode data the display fields are derived from. */
export interface SmartPlayDisplayData {
	seriesTitle?: string | undefined;
	releaseDate?: string | null | undefined;
	seasons?: ReadonlyArray<{ id: string; seasonNumber: number }> | undefined;
	episodes: ReadonlyArray<{
		id: string;
		seasonId?: string | null;
		episodeNumber?: number | null;
		title?: string | null;
	}>;
	mediaFiles: ReadonlyArray<{ id: string; episodeId: string | null }>;
}

/** Display fields of one playable file, or undefined when it would carry none. */
export function smartPlayDisplayForFile(fileId: string, data: SmartPlayDisplayData): SmartPlayDisplay | undefined {
	const file = data.mediaFiles.find((mediaFile) => mediaFile.id === fileId);
	if (!file) return undefined;

	const episode = file.episodeId ? data.episodes.find((candidate) => candidate.id === file.episodeId) : undefined;
	const season = episode?.seasonId ? data.seasons?.find((candidate) => candidate.id === episode.seasonId) : undefined;
	const seasonNumber = season?.seasonNumber;
	const episodeNumber = episode?.episodeNumber;
	const episodeTitle = episode?.title;
	const year = extractYear(data.releaseDate ?? undefined);
	const display: SmartPlayDisplay = {
		...(seasonNumber === undefined ? {} : { seasonNumber }),
		...(isNullish(episodeNumber) ? {} : { episodeNumber }),
		...(episodeTitle ? { episodeTitle } : {}),
		...(data.seriesTitle === undefined ? {} : { seriesTitle: data.seriesTitle }),
		...(year === undefined ? {} : { year }),
	};

	return Object.keys(display).length > 0 ? display : undefined;
}

/** Adds display metadata to a suggestion without changing its playback fields. */
export function withSmartPlayDisplay(suggestion: SmartPlaySuggestion, display: SmartPlayDisplay | undefined): SmartPlaySuggestion {
	if (!display) return suggestion;

	return {
		...suggestion,
		...(display.seasonNumber === undefined ? {} : { seasonNumber: display.seasonNumber }),
		...(display.episodeNumber === undefined ? {} : { episodeNumber: display.episodeNumber }),
		...(display.episodeTitle === undefined ? {} : { episodeTitle: display.episodeTitle }),
		...(display.seriesTitle === undefined ? {} : { seriesTitle: display.seriesTitle }),
		...(display.year === undefined ? {} : { year: display.year }),
	};
}

interface MediaFile {
	id: string;
	episodeId: string | null;
	updatedAt?: Date | undefined;
	isDefault?: boolean | undefined;
}

interface Episode {
	id: string;
	seasonNumber: number;
	episodeNumber: number;
	absoluteNumber?: number | null;
}

interface EpisodeWithSeason {
	id: string;
	seasonId: string;
	episodeNumber: number;
	absoluteNumber?: number | null;
}

interface Season {
	id: string;
	seasonNumber: number;
}

interface PlaybackProgress {
	mediaFileId: string;
	episodeId?: string | null | undefined;
	position: number;
	duration?: number | null | undefined;
	completed: boolean;
	audioStreamIndex?: number | null | undefined;
	subtitleId?: string | null | undefined;
	updatedAt?: Date | undefined;
}

export function selectPreferredMediaFile<T extends { id: string; isDefault?: boolean | undefined; updatedAt?: Date | undefined }>(
	mediaFiles: readonly T[],
): T | undefined {
	let newest: T | undefined;
	let newestDefault: T | undefined;
	for (const mediaFile of mediaFiles) {
		const target = mediaFile.isDefault ? newestDefault : newest;
		const targetTime = target?.updatedAt?.getTime() ?? 0;
		const mediaFileTime = mediaFile.updatedAt?.getTime() ?? 0;
		if (!target || mediaFileTime > targetTime || (mediaFileTime === targetTime && mediaFile.id < target.id)) {
			if (mediaFile.isDefault) newestDefault = mediaFile;
			else newest = mediaFile;
		}
	}

	return newestDefault ?? newest;
}

/** Episode with the most recent `updatedAt`; ties keep the last one in order, so a batch marking a whole season watched points at its final episode. */
export function findMostRecentProgress<E extends { id: string }, P extends { updatedAt?: Date | undefined }>(
	playableEpisodes: readonly E[],
	progressByEpisodeId: ReadonlyMap<string, P>,
): { episode: E; progress: P } | undefined {
	let best: { episode: E; progress: P } | undefined;
	for (const episode of playableEpisodes) {
		const progress = progressByEpisodeId.get(episode.id);
		if (!progress) continue;

		if (!best || (progress.updatedAt?.getTime() ?? 0) >= (best.progress.updatedAt?.getTime() ?? 0)) {
			best = { episode, progress };
		}
	}

	return best;
}

/** Episode right after `currentId` in the already-sorted list, or undefined at the end / when not found. */
export function nextEpisodeAfter<E extends { id: string }>(playableEpisodes: readonly E[], currentId: string): E | undefined {
	const currentIndex = playableEpisodes.findIndex((episode) => episode.id === currentId);
	if (currentIndex === -1 || currentIndex >= playableEpisodes.length - 1) return undefined;

	return playableEpisodes[currentIndex + 1];
}

/**
 * Preferred media file of the episode right after `currentId` in an already
 * ordered list. Callers own the ordering and the "no next episode" fallback
 * (the playback view scans later seasons; smart play already lists every
 * playable episode across seasons).
 */
export function selectNextEpisodeFile<
	E extends { id: string },
	F extends { id: string; isDefault?: boolean | undefined; updatedAt?: Date | undefined },
>(orderedEpisodes: readonly E[], currentId: string, mediaFilesFor: (episode: E) => readonly F[]): F | undefined {
	const next = nextEpisodeAfter(orderedEpisodes, currentId);

	return next ? selectPreferredMediaFile(mediaFilesFor(next)) : undefined;
}

/**
 * Next-episode file after `current` for the playback view, computed from the
 * smart-play source data of the show (so the view's own read can go): the
 * immediate next episode in the current season, else the first playable episode
 * of each later season in season order. Episodes are ordered by (seasonNumber,
 * episodeNumber) — the old row read's order; episodes without files stay in it
 * so the immediate next episode is still "no file" (which falls through to
 * later seasons) rather than skipping ahead within the season. The caller passes
 * the profile's episode order (including the title's numbering-mode fallback).
 */
export function selectNextEpisodeFileInSeries(
	episodes: readonly EpisodeWithSeason[],
	seasons: readonly Season[],
	mediaFiles: readonly MediaFile[],
	current: { id: string; seasonId: string },
	ordering: EpisodeOrdering = DEFAULT_EPISODE_ORDERING,
): string | null {
	const seasonNumberById = toMap(
		seasons,
		(season) => season.id,
		(season) => season.seasonNumber,
	);
	const seasonEpisodes: Array<EpisodeWithSeason & { seasonNumber: number }> = [];
	for (const episode of episodes) {
		const seasonNumber = seasonNumberById.get(episode.seasonId);
		if (seasonNumber !== undefined) seasonEpisodes.push({ ...episode, seasonNumber });
	}
	const ordered = orderEpisodes(seasonEpisodes, ordering);

	const filesByEpisode = groupBy(mediaFiles, (mediaFile) => mediaFile.episodeId);
	const filesOf = (episode: EpisodeWithSeason): readonly MediaFile[] => filesByEpisode.get(episode.id) ?? [];

	const nextFile = selectNextEpisodeFile(
		ordered.filter((entry) => entry.seasonId === current.seasonId),
		current.id,
		filesOf,
	);
	if (nextFile) return nextFile.id;

	// The current episode must be part of the show data for the later-season
	// fallback: without it there is no season number to compare against.
	const currentEntry = ordered.find((entry) => entry.id === current.id);
	if (!currentEntry) return null;

	const firstEpisodeBySeason = new Map<number, EpisodeWithSeason>();
	for (const entry of ordered) {
		if (!firstEpisodeBySeason.has(entry.seasonNumber)) firstEpisodeBySeason.set(entry.seasonNumber, entry);
	}

	for (const seasonNumber of [...firstEpisodeBySeason.keys()].toSorted((left, right) => left - right)) {
		if (seasonNumber <= currentEntry.seasonNumber) continue;

		const firstEpisode = firstEpisodeBySeason.get(seasonNumber);
		const file = firstEpisode ? selectPreferredMediaFile(filesOf(firstEpisode)) : undefined;
		if (file) return file.id;
	}

	return null;
}

export function selectMovieSmartPlay(mediaFiles: readonly MediaFile[], progress?: PlaybackProgress): SmartPlaySuggestion | undefined {
	if (progress && mediaFiles.some((f) => f.id === progress.mediaFileId)) {
		const continued = continueSuggestion(progress);
		if (continued) return continued;
	}

	const mediaFile = selectPreferredMediaFile(mediaFiles);

	return mediaFile ? { type: "new", mediaFileId: mediaFile.id } : undefined;
}

export function selectEpisodeSmartPlay(
	episodes: readonly Episode[],
	mediaFiles: readonly MediaFile[],
	watchedEpisodeIds: ReadonlySet<string>,
	progress: readonly PlaybackProgress[],
	ordering: EpisodeOrdering = DEFAULT_EPISODE_ORDERING,
): SmartPlaySuggestion | undefined {
	const filesByEpisode = groupBy(mediaFiles, (mediaFile) => mediaFile.episodeId);

	const playableEpisodes = orderEpisodes(
		episodes.filter((episode) => filesByEpisode.has(episode.id)),
		ordering,
	);

	return selectEpisodeSmartPlayFromPlayable(playableEpisodes, filesByEpisode, watchedEpisodeIds, progress);
}

/**
 * Smart play for episodes already in smart-play order: the caller owns the
 * ordering (computeSmartPlay's episode input is ordered once), so the playable
 * subset keeps that order and no second sort runs.
 */
export function selectOrderedEpisodeSmartPlay(
	episodes: readonly Episode[],
	mediaFiles: readonly MediaFile[],
	watchedEpisodeIds: ReadonlySet<string>,
	progress: readonly PlaybackProgress[],
): SmartPlaySuggestion | undefined {
	const filesByEpisode = groupBy(mediaFiles, (mediaFile) => mediaFile.episodeId);
	const playableEpisodes = episodes.filter((episode) => filesByEpisode.has(episode.id));

	return selectEpisodeSmartPlayFromPlayable(playableEpisodes, filesByEpisode, watchedEpisodeIds, progress);
}

function selectEpisodeSmartPlayFromPlayable(
	playableEpisodes: readonly Episode[],
	filesByEpisode: ReadonlyMap<string, readonly MediaFile[]>,
	watchedEpisodeIds: ReadonlySet<string>,
	progress: readonly PlaybackProgress[],
): SmartPlaySuggestion | undefined {
	if (playableEpisodes.length === 0) return undefined;

	const progressByEpisode = latestProgressByEpisode(progress, (item, episodeId) => {
		const files = filesByEpisode.get(episodeId);

		return Boolean(files?.some((file) => file.id === item.mediaFileId));
	});

	// Find the episode with the most recent progress activity
	const recent = findMostRecentProgress(playableEpisodes, progressByEpisode);
	if (recent) {
		const continued = continueSuggestion(recent.progress);
		if (continued) return continued;

		const nextEpisode = selectNextEpisodeFile(playableEpisodes, recent.episode.id, (episode) => filesByEpisode.get(episode.id) ?? []);
		if (nextEpisode) {
			return { type: "next_episode", mediaFileId: nextEpisode.id };
		}
	}

	const firstUnwatched = playableEpisodes.find((episode) => !watchedEpisodeIds.has(episode.id));
	if (firstUnwatched) {
		const mediaFile = selectPreferredMediaFile(filesByEpisode.get(firstUnwatched.id) ?? []);
		if (mediaFile) {
			return { type: watchedEpisodeIds.size > 0 ? "next_episode" : "new", mediaFileId: mediaFile.id };
		}
	}

	const firstEpisode = playableEpisodes[0];
	if (!firstEpisode) return undefined;

	const firstFile = selectPreferredMediaFile(filesByEpisode.get(firstEpisode.id) ?? []);

	return firstFile ? { type: "new", mediaFileId: firstFile.id } : undefined;
}

/** The "continue" suggestion for a partially watched episode. */
function continueSuggestion(progress: PlaybackProgress): SmartPlaySuggestion | undefined {
	if (isProgressCompleted(progress) || progress.position <= 0) return undefined;

	return {
		type: "continue",
		mediaFileId: progress.mediaFileId,
		...(progress.audioStreamIndex === undefined ? {} : { audioStreamIndex: progress.audioStreamIndex }),
		...(progress.subtitleId === undefined ? {} : { subtitleId: progress.subtitleId }),
	};
}
