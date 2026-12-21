import { sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { idColumn, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";

/**
 * Administrator-defined profile restrictions. A profile points at one policy or
 * none; "Kids" is only the name of a row an administrator may edit or delete.
 * The rules themselves are defined in code (`profile-policy-rules.registry.ts`),
 * so a new rule needs no migration: the row stores only the values it changes.
 */
export const profilePolicies = sqliteTable(
	"profile_policies",
	{
		id: idColumn,
		name: text("name").notNull(),
		description: text("description"),
		rules: text("rules", { mode: "json" }).$type<Record<string, unknown>>().notNull().default({}),

		...timestampColumns,
	},
	(t) => [uniqueIndex("profile_policies_name_unique").on(t.name)],
);
