import { sql } from "drizzle-orm";
import { check, index, integer, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { idColumn, tableRef, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { mediaFiles } from "@/integrations/drizzle-orm/schemas/media/media-files.schema";

export const subtitles = sqliteTable(
	"subtitles",
	{
		id: idColumn,
		mediaFileId: tableRef("media_file_id", () => mediaFiles.id, { onDelete: "cascade" }),

		language: text("language").notNull(),
		label: text("label"),
		format: text("format").notNull(),
		type: text("type", { enum: ["external", "embedded"] })
			.notNull()
			.default("external"),
		filePath: text("file_path"),
		streamIndex: integer("stream_index"),

		isDefault: integer("is_default", { mode: "boolean" }).notNull().default(false),
		isForced: integer("is_forced", { mode: "boolean" }).notNull().default(false),
		isHearingImpaired: integer("is_hearing_impaired", { mode: "boolean" }).notNull().default(false),
		machineTranslated: integer("machine_translated", { mode: "boolean" }).notNull().default(false),
		foreignPartsOnly: integer("foreign_parts_only", { mode: "boolean" }).notNull().default(false),
		fps: real("fps"),

		...timestampColumns,
	},
	(t) => [
		uniqueIndex("subtitles_external_unique")
			.on(t.mediaFileId, t.language, t.type)
			.where(sql`${t.type} = 'external'`),
		uniqueIndex("subtitles_embedded_unique")
			.on(t.mediaFileId, t.streamIndex)
			.where(sql`${t.type} = 'embedded'`),
		// Default subtitle list sorts by createdAt within a media file.
		index("subtitles_media_file_created_idx").on(t.mediaFileId, t.createdAt),
		// The global subtitle list's default sort (created_at, id) reads in index order instead of
		// scanning the table into a temp B-tree; the media-file index above cannot serve it.
		index("subtitles_created_id_idx").on(t.createdAt, t.id),
		// The subtitle-language probe is an EXISTS probe anchored on media_file_id,
		// served by subtitles_media_file_created_idx above. The language-first
		// index that sat here served no plan — the predicate goes through
		// LOWER(language), which a plain-column index cannot seek — and was
		// dropped; a seekable shape would be an expression index on LOWER(language).
		check("subtitles_type_check", sql`${t.type} IN ('external', 'embedded')`),
		check(
			"subtitles_source_check",
			sql`(${t.type} = 'external' AND ${t.filePath} IS NOT NULL AND ${t.streamIndex} IS NULL)
					OR (${t.type} = 'embedded' AND ${t.streamIndex} IS NOT NULL AND ${t.filePath} IS NULL)`,
		),
	],
);
