import { sql } from "drizzle-orm";
import { check, index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { idColumn, tableRef, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";

import { mediaFiles } from "./media-files.schema";

/** Container chapters of one media file, in playback order. Distinct from intro/credits markers. */
export const mediaChapters = sqliteTable(
	"media_chapters",
	{
		id: idColumn,
		mediaFileId: tableRef("media_file_id", () => mediaFiles.id, { onDelete: "cascade" }),

		title: text("title"),
		startSeconds: real("start_seconds").notNull(),
		endSeconds: real("end_seconds").notNull(),
		chapterIndex: integer("chapter_index").notNull(),

		...timestampColumns,
	},
	(t) => [
		index("media_chapters_media_file_start_idx").on(t.mediaFileId, t.startSeconds),
		index("media_chapters_media_file_index_idx").on(t.mediaFileId, t.chapterIndex),
		check("media_chapters_range_check", sql`${t.startSeconds} >= 0 AND ${t.endSeconds} >= ${t.startSeconds}`),
		check("media_chapters_index_check", sql`${t.chapterIndex} >= 0`),
	],
);
