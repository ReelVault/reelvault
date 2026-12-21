import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { idColumn, tableRef, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";

export const users = sqliteTable("users", {
	id: idColumn,

	// Better Auth
	name: text("name").notNull(),
	email: text("email", { length: 255 }).notNull().unique(),
	emailVerified: integer("emailVerified", { mode: "boolean" }).notNull(),
	image: text("image"),

	// Better Auth - Admin
	role: text("role").notNull().default("user"),
	banned: integer("banned", { mode: "boolean" }).notNull().default(false),
	banReason: text("banReason"),
	banExpires: integer("banExpires", { mode: "timestamp" }),

	// Better Auth - Two Factor
	twoFactorEnabled: integer("twoFactorEnabled", { mode: "boolean" }).notNull().default(false),

	// Per-user session policy; null means inherit the server-wide lifetime and no idle timeout.
	sessionLifetimeSeconds: integer("sessionLifetimeSeconds"),
	sessionIdleSeconds: integer("sessionIdleSeconds"),

	...timestampColumns,
});

export const sessions = sqliteTable(
	"session",
	{
		id: idColumn,
		userId: tableRef("userId", () => users.id, { onDelete: "cascade" }),

		// Better Auth
		token: text("token", { length: 255 }).notNull().unique(),
		ipAddress: text("ipAddress"),
		userAgent: text("userAgent"),

		// Better Auth - Admin
		impersonatedBy: text("impersonatedBy"),

		expiresAt: integer("expiresAt", { mode: "timestamp" }).notNull(),
		...timestampColumns,
	},
	(table) => [
		// userId-only lookups are served by the (userId, expiresAt) composite.
		index("session_expires_idx").on(table.expiresAt),
		index("session_user_expires_idx").on(table.userId, table.expiresAt),
		// Live-activity view filters by updatedAt and orders by it (no userId scope).
		index("session_updated_idx").on(table.updatedAt),
	],
);

export const accounts = sqliteTable(
	"account",
	{
		id: idColumn,
		userId: tableRef("userId", () => users.id, { onDelete: "cascade" }),
		accountId: text("accountId").notNull(),
		providerId: text("providerId").notNull(),

		idToken: text("idToken"),
		accessToken: text("accessToken"),
		refreshToken: text("refreshToken"),

		scope: text("scope"),
		password: text("password"),

		accessTokenExpiresAt: integer("accessTokenExpiresAt", { mode: "timestamp" }),
		refreshTokenExpiresAt: integer("refreshTokenExpiresAt", { mode: "timestamp" }),
		...timestampColumns,
	},
	(table) => [
		uniqueIndex("account_provider_account_unique").on(table.providerId, table.accountId),
		index("account_user_idx").on(table.userId),
	],
);

export const verifications = sqliteTable(
	"verification",
	{
		id: idColumn,

		identifier: text("identifier").notNull(),
		value: text("value").notNull(),

		expiresAt: integer("expiresAt", { mode: "timestamp" }).notNull(),
		...timestampColumns,
	},
	(table) => [index("verification_identifier_idx").on(table.identifier), index("verification_expires_idx").on(table.expiresAt)],
);

export const twoFactors = sqliteTable(
	"twoFactor",
	{
		id: idColumn,
		userId: tableRef("userId", () => users.id, { onDelete: "cascade" }),

		secret: text("secret").notNull(),
		backupCodes: text("backupCodes").notNull(),

		verified: integer("verified", { mode: "boolean" }).notNull().default(true),
		failedVerificationCount: integer("failedVerificationCount").notNull().default(0),

		lockedUntil: integer("lockedUntil", { mode: "timestamp" }),
	},
	(table) => [index("two_factor_user_idx").on(table.userId), index("two_factor_secret_idx").on(table.secret)],
);
