import { index, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { idColumn, nullableTableRef, tableRef, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { users } from "@/integrations/drizzle-orm/schemas/auth/auth.schema";

import { profilePolicies } from "./profile-policies.schema";

export const profiles = sqliteTable(
	"profiles",
	{
		id: idColumn,
		userId: tableRef("userId", () => users.id, { onDelete: "cascade" }),

		name: text("name").notNull(),
		avatarUrl: text("avatar_url"),
		pin: text("pin"),
		// Deleting a policy leaves its profiles unrestricted rather than deleting them.
		policyId: nullableTableRef("policy_id", () => profilePolicies.id, { onDelete: "set null" }),

		...timestampColumns,
	},
	(t) => [
		uniqueIndex("profiles_unique").on(t.name, t.userId),
		index("profiles_user_idx").on(t.userId),
		index("profiles_policy_idx").on(t.policyId),
	],
);
