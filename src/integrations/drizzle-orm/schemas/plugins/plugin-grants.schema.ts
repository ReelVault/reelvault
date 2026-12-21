import type { PluginCapabilityName } from "@reelvault/sdk/plugin";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";

/**
 * Administrator consent for a plugin's declared permissions.
 *
 * `capabilities` is the set actually granted — it can be a subset of the
 * manifest's declarations. `permissionsHash` fingerprints the declarations
 * (capabilities plus permission names and reasons); a mismatch means the
 * administrator never consented to the current manifest and the grant is
 * revoked. Legacy rows are created automatically for v1 plugins, which have
 * no permission model, and grant every declared capability.
 */
export const pluginGrants = sqliteTable("plugin_grants", {
	pluginId: text("plugin_id").primaryKey(),
	capabilities: text("capabilities", { mode: "json" }).$type<PluginCapabilityName[]>().notNull(),
	permissionsHash: text("permissions_hash").notNull(),

	approvedAt: integer("approved_at", { mode: "timestamp" }).notNull(),
	/** Admin user id, `legacy` for v1 auto-grants, or `deleted` once the approving account is removed. */
	approvedBy: text("approved_by").notNull(),
	legacy: integer("legacy", { mode: "boolean" }).notNull().default(false),
	revokedAt: integer("revoked_at", { mode: "timestamp" }),

	...timestampColumns,
});
