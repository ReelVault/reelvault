import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { idColumn, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";

/**
 * Single-use proof that an administrator allowed one registration. Only the
 * SHA-256 of the token is stored; the raw token exists in the response that
 * issued it and is never persisted. Consumption is an atomic conditional
 * update, so a token cannot register two accounts across processes or
 * replicas. User ids are audit snapshots, not foreign keys.
 */
export const registrationInvites = sqliteTable(
	"registration_invites",
	{
		id: idColumn,
		tokenHash: text("token_hash").notNull(),
		expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
		consumedAt: integer("consumed_at", { mode: "timestamp" }),
		createdByUserId: text("created_by_user_id"),
		consumedByUserId: text("consumed_by_user_id"),

		...timestampColumns,
	},
	(table) => [
		uniqueIndex("registration_invites_token_hash_uidx").on(table.tokenHash),
		index("registration_invites_expires_at_idx").on(table.expiresAt),
		// The active cap and lookups read unconsumed rows by expiry.
		index("registration_invites_active_idx").on(table.consumedAt, table.expiresAt),
		index("registration_invites_created_by_user_id_idx").on(table.createdByUserId),
	],
);
