import { primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { tableRef, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";

import { libraries } from "./libraries.schema";

/**
 * Files and directories a curator blocked from future scans. A path blocks
 * itself and everything below it; unlike a dismissed finding, a block survives
 * the file being pruned and applies before ingest is enqueued.
 */
export const scanBlockedPaths = sqliteTable(
	"scan_blocked_paths",
	{
		libraryId: tableRef("library_id", () => libraries.id, { onDelete: "cascade" }),
		path: text("path").notNull(),
		...timestampColumns,
	},
	// The composite primary key already indexes (library_id, path) for the
	// per-library list and its path ordering; a second index duplicated it.
	(table) => [primaryKey({ columns: [table.libraryId, table.path] })],
);
