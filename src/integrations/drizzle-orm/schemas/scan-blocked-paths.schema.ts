import { index, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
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
	(table) => [
		primaryKey({ columns: [table.libraryId, table.path] }),
		index("scan_blocked_paths_library_path_idx").on(table.libraryId, table.path),
	],
);
