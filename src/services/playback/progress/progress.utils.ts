import type { MetadataPlaybackProgress, UpdatePlaybackProgress, WatchStatus } from "@reelvault/sdk/common";

import { isCompleted, normalizePlaybackPosition } from "@/modules/streaming/utils/playback-position.utils";

/**
 * A saved position at or past the completion threshold is the end credits: it is
 * finished even when the row was written before the server marked it as such.
 */
export function isProgressCompleted(progress: { completed: boolean; position: number; duration?: number | null | undefined }): boolean {
	return progress.completed || isCompleted(progress.position, progress.duration ?? 0);
}

/** Normalizes a stream-track language: blank values clear the stored preference. */
export function normalizeStreamPrefLanguage(value: string | null | undefined): string | null {
	const trimmed = value?.trim() ?? "";

	return trimmed.length > 0 ? trimmed : null;
}

/** Tracks not named in this write stay as the profile last chose them. */
export function resolveTracks(
	body: UpdatePlaybackProgress,
	existingProgress: { audioStreamIndex?: number | null; subtitleId?: string | null } | undefined,
): { audioStreamIndex: number | null | undefined; subtitleId: string | null | undefined } {
	return {
		audioStreamIndex: body.audioStreamIndex === undefined ? existingProgress?.audioStreamIndex : body.audioStreamIndex,
		subtitleId: body.subtitleId === undefined ? existingProgress?.subtitleId : body.subtitleId,
	};
}

/** The position and completion state a progress write resolves to. */
export function resolveProgressState(body: UpdatePlaybackProgress, duration: number): { position: number; completed: boolean } {
	// "Mark watched" writes MAX_SAFE_INTEGER; a file with no known duration
	// cannot satisfy the ratio check, so honor the explicit intent instead of
	// storing a bogus position and leaving the row incomplete.
	const requestedPosition = body.position ?? 0;
	const explicitComplete = requestedPosition >= Number.MAX_SAFE_INTEGER && duration <= 0;
	const position = explicitComplete ? 0 : normalizePlaybackPosition(requestedPosition, duration);

	return { position, completed: explicitComplete || isCompleted(position, duration) };
}

/**
 * The card badge of a title, decided like its title page: a series is watched only
 * when every episode is. Only an in-progress title carries a percentage — the
 * playhead of a movie, the share of watched episodes of a series.
 */
export function toWatchStatus(metadataId: string, progress: MetadataPlaybackProgress | null): WatchStatus {
	if (progress?.status !== "in_progress") return { metadataId, status: progress?.status ?? "unwatched", progressPercent: null };

	let progressPercent: number | null = null;
	if (progress.progress && progress.progress.duration > 0) {
		progressPercent = Math.round((progress.progress.position / progress.progress.duration) * 100);
	} else if (progress.totalEpisodes > 0) {
		progressPercent = Math.round((progress.completedEpisodes / progress.totalEpisodes) * 100);
	}

	return { metadataId, status: "in_progress", progressPercent: progressPercent === null ? null : Math.min(progressPercent, 100) };
}

/**
 * Keeps the most recently updated progress row per episode id. `keep` filters
 * rows before they compete (e.g. only rows pointing at a playable media file).
 */
export function latestProgressByEpisode<T extends { episodeId?: string | null | undefined; updatedAt?: Date | undefined }>(
	rows: readonly T[],
	keep?: (row: T, episodeId: string) => boolean,
): Map<string, T> {
	const byEpisode = new Map<string, T>();
	for (const row of rows) {
		const episodeId = row.episodeId;
		if (!episodeId) continue;

		if (keep && !keep(row, episodeId)) continue;

		const existing = byEpisode.get(episodeId);
		if (!existing || (row.updatedAt?.getTime() ?? 0) > (existing.updatedAt?.getTime() ?? 0)) {
			byEpisode.set(episodeId, row);
		}
	}

	return byEpisode;
}
