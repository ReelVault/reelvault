import type { InferTable } from "@/integrations/drizzle-orm/database.types";

/** Public shape of one stored chapter; the row's `chapterIndex` becomes `index`. */
export interface PublicMediaChapter {
	id: string;
	title: string | null;
	startSeconds: number;
	endSeconds: number;
	index: number;
}

type MediaChapterRow = InferTable<"mediaChapters">;

export function toPublicChapter(row: MediaChapterRow): PublicMediaChapter {
	return {
		id: row.id,
		title: row.title,
		startSeconds: row.startSeconds,
		endSeconds: row.endSeconds,
		index: row.chapterIndex,
	};
}

/** Chapters in playback order; callers omit the response field entirely when this is empty. */
export function toPublicChapters(rows: readonly MediaChapterRow[]): PublicMediaChapter[] {
	return rows.toSorted((left, right) => left.chapterIndex - right.chapterIndex).map((row) => toPublicChapter(row));
}
