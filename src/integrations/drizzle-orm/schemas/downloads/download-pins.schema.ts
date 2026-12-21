import { sqliteTable, text } from "drizzle-orm/sqlite-core";

import { timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";

import { downloads } from "./downloads.schema";

/**
 * One row per pinned download. A pin keeps a finished download out of the
 * watched-retention sweep; deleting the download cascades the pin away.
 */
export const downloadPins = sqliteTable("download_pins", {
	downloadId: text("download_id")
		.primaryKey()
		.references(() => downloads.id, { onDelete: "cascade" }),
	...timestampColumns,
});
