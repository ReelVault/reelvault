import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { idColumn, nullableTableRef, tableRef, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { users } from "@/integrations/drizzle-orm/schemas/auth/auth.schema";
import { profiles } from "@/integrations/drizzle-orm/schemas/users/profiles.schema";

export const notifications = sqliteTable(
	"notifications",
	{
		id: idColumn,
		userId: tableRef("userId", () => users.id, { onDelete: "cascade" }),
		profileId: nullableTableRef("profile_id", () => profiles.id, { onDelete: "cascade" }),

		type: text("type").notNull(),
		title: text("title").notNull(),
		message: text("message"),
		data: text("data", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
		link: text("link"),
		// Set only by the plugin notification capability — attribution for the
		// per-plugin daily quota; core/system notifications leave it NULL.
		sourcePluginId: text("source_plugin_id"),

		readAt: integer("read_at", { mode: "timestamp" }),
		...timestampColumns,
	},
	(table) => [
		index("notifications_user_created_idx").on(table.userId, table.createdAt),
		index("notifications_profile_created_idx").on(table.profileId, table.createdAt),
		// The unread list filters (userId, read_at IS NULL) and orders by
		// created_at; the old two-column index left every unread row to a sort.
		index("notifications_user_read_created_idx").on(table.userId, table.readAt, table.createdAt),
		index("notifications_plugin_created_idx").on(table.sourcePluginId, table.createdAt),
		// The retention prune selects a created_at range ordered by
		// (created_at, id) with no user, profile or plugin predicate, so none
		// of the leading-column indexes above can serve it.
		index("notifications_created_id_idx").on(table.createdAt, table.id),
	],
);
