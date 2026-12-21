import type { MetadataPlaybackProgress, PlaybackItemStatus, PlaybackProgressItem } from "@reelvault/sdk/common";

import { maxBy } from "@/utils/array/array.utils";

import { decideProgressResume } from "./resume-position.utils";

export function getPlaybackItemStatus(progress: readonly PlaybackProgressItem[]): PlaybackItemStatus {
	// Status follows whichever record was updated most recently, not "any completed
	// record ever, no matter how old". Previously, a movie watched months ago but
	// recently restarted (position > 0, completed: false, newer updatedAt) still came
	// back as "watched" because an older completed row outranked it unconditionally —
	// so a rewatch-in-progress never showed up as in_progress.
	const latest = maxBy(progress, (item) => new Date(item.updatedAt).getTime());

	if (!latest) return { status: "unwatched", progress: null, resumePositionSeconds: null };

	const { completed, resumePositionSeconds } = decideProgressResume(latest);

	if (completed) return { status: "watched", progress: { ...latest, completed: true }, resumePositionSeconds };

	if (latest.position > 0) return { status: "in_progress", progress: latest, resumePositionSeconds };

	return { status: "unwatched", progress: latest, resumePositionSeconds };
}

/** One title's pre-aggregated watch-status inputs (see the lean batch reader). */
export interface WatchStatusAggregateRow {
	type: string | null;
	totalPlayable: number;
	completedEpisodes: number;
	progressEpisodes: number;
	moviePosition: number | null;
	movieDuration: number | null;
	movieCompleted: number | null;
}

/**
 * The progress DTO the status computation decides from, rebuilt from the
 * per-title aggregates: a movie decides from its latest progress row alone
 * (through the same latest-wins pick), a series from its episode counts.
 * A missing title (`type: null`) has no progress, like the full read.
 */
export function watchStatusProgress(row: WatchStatusAggregateRow): MetadataPlaybackProgress | null {
	if (row.type === null) return null;

	if (row.type === "movie") {
		const items: PlaybackProgressItem[] = [];
		if (row.moviePosition !== null) {
			items.push({
				mediaFileId: "",
				position: row.moviePosition,
				duration: row.movieDuration ?? 0,
				completed: (row.movieCompleted ?? 0) !== 0,
				updatedAt: "1970-01-01T00:00:00.000Z",
			});
		}

		return { ...getPlaybackItemStatus(items), fileProgress: {}, completedEpisodes: 0, totalEpisodes: 0, episodes: {} };
	}

	let status: "in_progress" | "unwatched" | "watched" = "unwatched";
	if (row.totalPlayable > 0 && row.completedEpisodes === row.totalPlayable) status = "watched";
	else if (row.progressEpisodes > 0) status = "in_progress";

	return {
		status,
		progress: null,
		resumePositionSeconds: null,
		completedEpisodes: row.completedEpisodes,
		totalEpisodes: row.totalPlayable,
		episodes: {},
		fileProgress: {},
	};
}
