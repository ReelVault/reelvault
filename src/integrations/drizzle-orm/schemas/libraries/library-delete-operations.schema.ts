import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { idColumn, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";

import { libraries } from "./libraries.schema";

/** The file references of one committed media page, kept until its files are gone. */
export interface PendingLibraryDeleteCleanup {
	artifactStorageKeys: string[];
	subtitleFilePaths: Array<string | null>;
	subtitleIds: string[];
	/** Absent on a marker written before the path-keyed rendition cleanup shipped. */
	subtitleMediaFilePaths?: Array<{ subtitleId: string; mediaFilePath: string }>;
}

/**
 * Resume state for a library deletion interrupted between pages. The cursor and
 * candidate titles are committed with each media-page delete; `pendingCleanup`
 * holds the files of that page until the cleanup step finishes, so a crash after
 * the commit still knows which files to remove. The row is removed on success
 * and on an explicitly abandoned delete.
 */
export const libraryDeleteOperations = sqliteTable(
	"library_delete_operations",
	{
		id: idColumn,
		libraryId: text("library_id")
			.notNull()
			.unique()
			.references(() => libraries.id, { onDelete: "cascade" }),
		cursor: text("cursor"),
		state: text("state", { enum: ["deleting", "finalizing"] })
			.notNull()
			.default("deleting"),
		candidateMetadataIds: text("candidate_metadata_ids", { mode: "json" }).$type<string[]>().notNull(),
		processedPages: integer("processed_pages").notNull().default(0),
		processedMediaFiles: integer("processed_media_files").notNull().default(0),
		pendingCleanup: text("pending_cleanup", { mode: "json" }).$type<PendingLibraryDeleteCleanup>(),
		...timestampColumns,
	},
	(table) => [index("library_delete_operations_state_updated_idx").on(table.state, table.updatedAt)],
);
