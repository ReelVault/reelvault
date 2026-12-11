import type { FFProbeChapter } from "@/integrations/ffprobe/ffprobe.types";
import { parseColonSeparatedSeconds } from "@/utils/time/time.utils";
import { isFiniteNumber } from "@/utils/types/type.utils";

/** A file never stores more chapters than this, however many the container advertises. */
export const MAX_MEDIA_CHAPTERS = 500;

/** One chapter row to persist, with the zero-based playback order already assigned. */
export interface ChapterRowDraft {
	title: string | null;
	startSeconds: number;
	endSeconds: number;
	index: number;
}

/**
 * Converts every usable ffprobe chapter into a row draft. Unnamed chapters are
 * kept (the list is not a marker heuristic), malformed and inverted ranges are
 * dropped, and the first 500 chapters by start time survive. Order is assigned
 * after sorting so `index` and `start_seconds` agree for every stored row.
 */
export function mapChaptersToRows(chapters: readonly FFProbeChapter[]): ChapterRowDraft[] {
	const drafts: Array<Omit<ChapterRowDraft, "index">> = [];
	for (const chapter of chapters) {
		const startSeconds = parseColonSeparatedSeconds(chapter.start_time);
		const endSeconds = parseColonSeparatedSeconds(chapter.end_time);
		if (!(isFiniteNumber(startSeconds) && isFiniteNumber(endSeconds))) continue;
		if (startSeconds < 0 || endSeconds < startSeconds) continue;

		const title = chapter.tags?.title?.trim() ?? null;
		drafts.push({ title: title === "" ? null : title, startSeconds, endSeconds });
	}

	return drafts
		.toSorted((left, right) => left.startSeconds - right.startSeconds)
		.slice(0, MAX_MEDIA_CHAPTERS)
		.map((draft, index) => ({ ...draft, index }));
}
