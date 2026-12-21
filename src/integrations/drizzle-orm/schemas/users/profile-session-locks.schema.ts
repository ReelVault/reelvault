import { sqliteTable, text } from "drizzle-orm/sqlite-core";

import { tableRef, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { sessions } from "@/integrations/drizzle-orm/schemas/auth/auth.schema";

import { profiles } from "./profiles.schema";

/**
 * A sign-in session that entered a profile whose policy locks switching. The
 * lock lives on the server, so dropping or rewriting the profile cookie cannot
 * leave the profile; only a switch that passes the policy's checks moves or
 * clears it. Ending the session or deleting the profile removes the row.
 */
export const profileSessionLocks = sqliteTable("profile_session_locks", {
	sessionId: text("session_id")
		.primaryKey()
		.references(() => sessions.id, { onDelete: "cascade" }),
	profileId: tableRef("profile_id", () => profiles.id, { onDelete: "cascade" }),
	...timestampColumns,
});
