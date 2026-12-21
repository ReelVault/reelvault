import { selectCompatibleProgress } from "@reelvault/sdk/common/playback-progress.utils";

import { DEFAULT_EPISODE_ORDERING, type EpisodeOrdering } from "@/config/playback-rules.config";
import type { SmartPlaySuggestion } from "@/modules/streaming/streaming.types";
import { latestProgressByEpisode } from "@/services/playback/progress/progress.utils";
import { decideProgressResume, resumePositionSeconds } from "@/services/playback/progress/resume-position.utils";
import { orderEpisodes } from "@/services/playback/queue/episode-order.resolver";
import { groupBy, toMap } from "@/utils/array/array.utils";
import { extractYear } from "@/utils/media/media-match/normalize.utils";
import { selectPreferredMediaFile } from "@/utils/media/preferred-media-file.utils";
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
	duration?: number | null | undefined;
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

/** An episode placed in next-episode order: its own season row and that season's number. */
interface NextEpisodeCandidate {
	id: string;
	seasonId: string;
	seasonNumber: number;
}

/**
 * Next-episode file after `current` in an already-ordered episode list (the
 * caller owns the ordering and the media-file grouping): the preferred file of
 * the immediate next episode in the current season, else the preferred file of
 * the first episode of each later season in season-number order. Episodes
 * without files stay in the list, so an immediate next episode with no file
 * falls through to later seasons rather than skipping ahead within the season,
 * and a later season is tried by its first episode only. A `current` outside
 * the list has no next episode.
 */
export function selectNextEpisodeFileFromOrdered(
	orderedEpisodes: readonly NextEpisodeCandidate[],
	filesByEpisode: ReadonlyMap<string, readonly MediaFile[]>,
	current: { id: string; seasonId: string },
): string | null {
	let currentIndex = -1;
	for (let index = 0; index < orderedEpisodes.length; index++) {
		if (orderedEpisodes[index]?.id === current.id) {
			currentIndex = index;
			break;
		}
	}
	if (currentIndex === -1) return null;

	const currentEntry = orderedEpisodes[currentIndex];
	if (!currentEntry) return null;

	const immediate = immediateNextEpisodeFileId(orderedEpisodes, filesByEpisode, current, currentIndex, currentEntry);
	if (immediate) return immediate;

	return firstFileOfLaterSeason(orderedEpisodes, filesByEpisode, currentEntry);
}

/**
 * Preferred file of the episode right after the current one within its own
 * season's list. A caller naming a different season for this episode has no
 * immediate next episode; an immediate next episode without a file also
 * yields none, so the later-season scan still runs.
 */
function immediateNextEpisodeFileId(
	orderedEpisodes: readonly NextEpisodeCandidate[],
	filesByEpisode: ReadonlyMap<string, readonly MediaFile[]>,
	current: { id: string; seasonId: string },
	currentIndex: number,
	currentEntry: NextEpisodeCandidate,
): string | undefined {
	if (currentEntry.seasonId !== current.seasonId) return undefined;

	for (let index = currentIndex + 1; index < orderedEpisodes.length; index++) {
		const entry = orderedEpisodes[index];
		if (!entry || entry.seasonId !== current.seasonId) continue;

		return selectPreferredMediaFile(filesByEpisode.get(entry.id) ?? [])?.id;
	}

	return undefined;
}

/** Preferred file of the first episode of each later season, in season-number order. */
function firstFileOfLaterSeason(
	orderedEpisodes: readonly NextEpisodeCandidate[],
	filesByEpisode: ReadonlyMap<string, readonly MediaFile[]>,
	currentEntry: NextEpisodeCandidate,
): string | null {
	const firstEpisodeBySeason = new Map<number, NextEpisodeCandidate>();
	for (const entry of orderedEpisodes) {
		if (entry.seasonNumber <= currentEntry.seasonNumber) continue;
		if (!firstEpisodeBySeason.has(entry.seasonNumber)) firstEpisodeBySeason.set(entry.seasonNumber, entry);
	}

	for (const seasonNumber of [...firstEpisodeBySeason.keys()].toSorted((left, right) => left - right)) {
		const firstEpisode = firstEpisodeBySeason.get(seasonNumber);
		const file = firstEpisode ? selectPreferredMediaFile(filesByEpisode.get(firstEpisode.id) ?? []) : undefined;
		if (file) return file.id;
	}

	return null;
}

/**
 * Next-episode file after `current` for the playback view, computed from the
 * smart-play source data of the show (so the view's own read can go). Episodes
 * are ordered by the profile's episode order (including the title's
 * numbering-mode fallback) over their actual season numbers; episodes whose
 * season is not part of the show data are left out.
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
		if (seasonNumber !== undefined) {
			seasonEpisodes.push({
				id: episode.id,
				seasonId: episode.seasonId,
				seasonNumber,
				episodeNumber: episode.episodeNumber,
				absoluteNumber: episode.absoluteNumber ?? null,
			});
		}
	}
	const ordered = orderEpisodes(seasonEpisodes, ordering);
	const filesByEpisode = groupBy(mediaFiles, (mediaFile) => mediaFile.episodeId);

	return selectNextEpisodeFileFromOrdered(ordered, filesByEpisode, current);
}

export function selectMovieSmartPlay(mediaFiles: readonly MediaFile[], progress?: PlaybackProgress): SmartPlaySuggestion | undefined {
	if (progress) {
		const progressFile = mediaFiles.find((file) => file.id === progress.mediaFileId);
		if (progressFile) {
			const continued = continueSuggestion(progress, progressFile.duration);
			if (continued) return continued;
		}
	}

	const mediaFile = selectPreferredMediaFile(mediaFiles);

	return mediaFile ? { type: "new", mediaFileId: mediaFile.id, resumePositionSeconds: null } : undefined;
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

	return selectOrderedGroupedEpisodeSmartPlay(episodes, filesByEpisode, watchedEpisodeIds, progress);
}

/**
 * Smart play for episodes already in smart-play order with their media files
 * already grouped by episode, so a caller that grouped the files for another
 * selection (next episode) shares the grouping instead of rebuilding it.
 */
export function selectOrderedGroupedEpisodeSmartPlay(
	episodes: readonly Episode[],
	filesByEpisode: ReadonlyMap<string, readonly MediaFile[]>,
	watchedEpisodeIds: ReadonlySet<string>,
	progress: readonly PlaybackProgress[],
): SmartPlaySuggestion | undefined {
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
		const recentFile = (filesByEpisode.get(recent.episode.id) ?? []).find((file) => file.id === recent.progress.mediaFileId);
		const continued = continueSuggestion(recent.progress, recentFile?.duration);
		if (continued) return continued;

		const nextEpisode = selectNextEpisodeFile(playableEpisodes, recent.episode.id, (episode) => filesByEpisode.get(episode.id) ?? []);
		if (nextEpisode) {
			return {
				type: "next_episode",
				mediaFileId: nextEpisode.id,
				resumePositionSeconds: targetResumePositionSeconds(nextEpisode, nextEpisode.episodeId, progressByEpisode, progress),
			};
		}
	}

	const firstUnwatched = playableEpisodes.find((episode) => !watchedEpisodeIds.has(episode.id));
	if (firstUnwatched) {
		const mediaFile = selectPreferredMediaFile(filesByEpisode.get(firstUnwatched.id) ?? []);
		if (mediaFile) {
			return {
				type: watchedEpisodeIds.size > 0 ? "next_episode" : "new",
				mediaFileId: mediaFile.id,
				resumePositionSeconds: targetResumePositionSeconds(mediaFile, firstUnwatched.id, progressByEpisode, progress),
			};
		}
	}

	const firstEpisode = playableEpisodes[0];
	if (!firstEpisode) return undefined;

	const firstFile = selectPreferredMediaFile(filesByEpisode.get(firstEpisode.id) ?? []);
	if (!firstFile) return undefined;

	return {
		type: "new",
		mediaFileId: firstFile.id,
		resumePositionSeconds: targetResumePositionSeconds(firstFile, firstEpisode.id, progressByEpisode, progress),
	};
}

/**
 * Resume target of a suggested file: its episode's newest progress when that
 * runtime fits the target file (the compat playback-view rule), else the
 * target file's own saved progress.
 */
function targetResumePositionSeconds(
	targetFile: MediaFile,
	targetEpisodeId: string | null | undefined,
	progressByEpisode: ReadonlyMap<string, PlaybackProgress>,
	progressRows: readonly PlaybackProgress[],
): number | null {
	const episodeProgress = targetEpisodeId ? progressByEpisode.get(targetEpisodeId) : undefined;
	if (episodeProgress && selectCompatibleProgress([episodeProgress], targetFile.duration)) {
		return resumePositionSeconds(episodeProgress, targetFile.duration);
	}
	if (episodeProgress?.mediaFileId === targetFile.id) return null;

	const fileProgress = progressRows.find((row) => row.mediaFileId === targetFile.id);

	return resumePositionSeconds(fileProgress, targetFile.duration);
}

/** The "continue" suggestion for a partially watched episode. */
function continueSuggestion(progress: PlaybackProgress, mediaFileDuration?: number | null): SmartPlaySuggestion | undefined {
	const decision = decideProgressResume(progress, mediaFileDuration);
	if (decision.completed || progress.position <= 0) return undefined;

	return {
		type: "continue",
		mediaFileId: progress.mediaFileId,
		...(progress.audioStreamIndex === undefined ? {} : { audioStreamIndex: progress.audioStreamIndex }),
		...(progress.subtitleId === undefined ? {} : { subtitleId: progress.subtitleId }),
		resumePositionSeconds: decision.resumePositionSeconds,
	};
}
