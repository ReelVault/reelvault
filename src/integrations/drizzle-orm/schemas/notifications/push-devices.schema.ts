import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { idColumn, nullableTableRef, tableRef, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { sessions, users } from "@/integrations/drizzle-orm/schemas/auth/auth.schema";
import { profiles } from "@/integrations/drizzle-orm/schemas/users/profiles.schema";

/**
 * A phone that receives push notifications. `token` is the Expo push token of one app install and is unique on
 * this server: registering it again updates the row. A token registered by another account is refused, never
 * moved - a token alone does not prove who owns the phone. `profile_id` is the profile whose profile-scoped
 * notifications the device receives; NULL means account-level notifications only. Deleting that profile keeps
 * the device and clears the profile. `session_id` is the auth session that registered the device; revoking or
 * signing out of that session removes the device, while the account's other sign-ins keep theirs. Deleting the
 * session cascades to its device. The failure counters record delivery errors Expo reports; a device is removed
 * once they reach the service's bound. The token is never returned by the API.
 */
export const pushDevices = sqliteTable(
	"push_devices",
	{
		id: idColumn,
		userId: tableRef("user_id", () => users.id, { onDelete: "cascade" }),
		sessionId: nullableTableRef("session_id", () => sessions.id, { onDelete: "cascade" }),
		profileId: nullableTableRef("profile_id", () => profiles.id, { onDelete: "set null" }),

		platform: text("platform", { enum: ["android", "ios"] }).notNull(),
		token: text("token").notNull(),
		appVersion: text("app_version"),
		deviceName: text("device_name"),

		failureCount: integer("failure_count").notNull().default(0),
		lastFailureAt: integer("last_failure_at", { mode: "timestamp" }),
		lastSeenAt: integer("last_seen_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),

		...timestampColumns,
	},
	(t) => [
		uniqueIndex("push_devices_token_unique").on(t.token),
		index("push_devices_user_idx").on(t.userId),
		index("push_devices_session_idx").on(t.sessionId),
		index("push_devices_profile_idx").on(t.profileId),
	],
);
