import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { idColumn, nullableTableRef } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { users } from "@/integrations/drizzle-orm/schemas/auth/auth.schema";

/** The version one component runs before a combined install and the version it is installed at. */
export interface UpdateHistoryComponentVersions {
	fromVersion: string | null;
	toVersion: string;
}

/** The server and the web UI of a combined install, each with its own from and to version. */
export interface UpdateHistoryComponents {
	server: UpdateHistoryComponentVersions;
	web: UpdateHistoryComponentVersions;
}

/** One install or rollback of the server or the web UI, from the request until its outcome is known. */
export const updateHistory = sqliteTable(
	"update_history",
	{
		id: idColumn,
		actorUserId: nullableTableRef("actor_user_id", () => users.id, { onDelete: "set null" }),

		action: text("action", { enum: ["install", "rollback"] }).notNull(),
		target: text("target", { enum: ["server", "web"] }).notNull(),
		status: text("status", { enum: ["running", "succeeded", "failed", "cancelled"] }).notNull(),

		fromVersion: text("from_version"),
		toVersion: text("to_version").notNull(),
		errorMessage: text("error_message"),
		/** Pre-update database backup linked to this server install or rollback; null for web runs and older rows. */
		backupFileName: text("backup_file_name"),
		/** Both components of a combined install; null for a run of one component. */
		components: text("components", { mode: "json" }).$type<UpdateHistoryComponents>(),

		startedAt: integer("started_at", { mode: "timestamp" }).notNull(),
		finishedAt: integer("finished_at", { mode: "timestamp" }),
	},
	(table) => [index("update_history_started_idx").on(table.startedAt), index("update_history_status_idx").on(table.status)],
);
