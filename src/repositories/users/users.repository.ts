import type { AdminUsersQuery, SelectFields } from "@reelvault/sdk/common";
import { and, eq, gt, gte, inArray, isNotNull, isNull, lte, or, type SQL, sql } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { anyOf, filterLike } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import { buildWhereConditions, type QueryMap } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { applySorting } from "@/integrations/drizzle-orm/query/parsing/sorting.parser";
import type { FindFirstReadParams } from "@/integrations/drizzle-orm/query/primary-id.reader";
import { mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { selectFirstWithFields } from "@/integrations/drizzle-orm/query/table-access/field-projection.utils";
import { defineRepository, defineTableAccess } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import { parseDateBound } from "@/utils/time/time.utils";
import { normalizeLower } from "@/utils/types/type.utils";

const users = defineTableAccess("users", {
	primaryKeyColumn: "id",
});

/** The stored user row: timestamps stay real `Date` objects until a service fills an SDK DTO. */
export type UserRow = typeof schema.users.$inferSelect;

export type AdminUsersFilters = Pick<
	AdminUsersQuery,
	"q" | "role" | "status" | "createdFrom" | "createdTo" | "lastActiveFrom" | "lastActiveTo"
>;
/** Required, concrete sort values: the SDK query type allows an explicit `undefined`. */
export interface AdminUsersSorting {
	sortBy: NonNullable<AdminUsersQuery["sortBy"]>;
	sortOrder: "asc" | "desc";
}

/**
 * Last activity has no column on `users`: it is the newest session use. The
 * correlated probe keeps the filter and the sort inside one SQL statement, so
 * COUNT and the page always agree and no post-filtering can shift a page.
 */
const lastActiveSeconds =
	sql<number>`(select max(${schema.sessions.updatedAt}) from ${schema.sessions} where ${schema.sessions.userId} = ${users.table.id})`.mapWith(
		Number,
	);

function lastActiveBound(value: string, bound: "from" | "to"): SQL {
	const field = bound === "from" ? "lastActiveFrom" : "lastActiveTo";
	const seconds = Math.floor(parseDateBound(value, field).getTime() / 1000);

	return bound === "from" ? gte(lastActiveSeconds, seconds) : lte(lastActiveSeconds, seconds);
}

const USERS_SORT_DEFAULTS = { sortBy: "createdAt", sortOrder: "desc" } as const;

/** One SQL handler per filter key, shared by the page and its COUNT. */
export const adminUsersQueryMap: QueryMap<AdminUsersFilters, AdminUsersSorting> = {
	filters: {
		q: (value) => {
			const term = value.trim();
			return term ? anyOf(filterLike(users.table.name, term), filterLike(users.table.email, term)) : sql`1 = 0`;
		},
		role: (value) => eq(users.table.role, value),
		// Same verdict as the auth resolver: a timed block that has elapsed no longer blocks.
		status: (value) => {
			const now = new Date();
			if (value === "blocked") {
				return and(eq(users.table.banned, true), or(isNull(users.table.banExpires), gt(users.table.banExpires, now)));
			}

			return or(eq(users.table.banned, false), and(isNotNull(users.table.banExpires), lte(users.table.banExpires, now)));
		},
		createdFrom: (value) => gte(users.table.createdAt, parseDateBound(value, "createdFrom")),
		createdTo: (value) => lte(users.table.createdAt, parseDateBound(value, "createdTo")),
		lastActiveFrom: (value) => lastActiveBound(value, "from"),
		lastActiveTo: (value) => lastActiveBound(value, "to"),
	},
	orderBy: {
		name: users.table.name,
		createdAt: users.table.createdAt,
		lastActiveAt: lastActiveSeconds,
	},
	defaults: USERS_SORT_DEFAULTS,
};

const overrides = {
	// Better Auth stores e-mails lowercased, so the lookup folds case the same way.
	async findByEmail(email: string): Promise<UserRow | undefined> {
		return await getUsersRepository().findFirst({ where: eq(users.table.email, normalizeLower(email)) });
	},

	async findById(userId: string): Promise<UserRow | undefined> {
		return await getUsersRepository().selectFirst({ where: eq(users.table.id, userId) });
	},

	async findForAdministration(
		query: AdminUsersFilters & Pick<AdminUsersQuery, "sortBy" | "sortOrder">,
		params: { limit: number; offset: number },
	) {
		const where = buildWhereConditions(query, adminUsersQueryMap.filters);
		const sortBy = query.sortBy ?? USERS_SORT_DEFAULTS.sortBy;
		const sortOrder = query.sortOrder ?? USERS_SORT_DEFAULTS.sortOrder;

		return await users.findOffsetPage({
			where,
			orderBy: applySorting(adminUsersQueryMap.orderBy[sortBy], sortOrder),
			limit: params.limit,
			offset: params.offset,
			tiebreakerOrder: sortOrder,
		});
	},

	/** Whether any account exists — the first-run check needs a yes/no answer, not a total. */
	async hasAny(): Promise<boolean> {
		const [row] = await getUsersRepository().selectMany({ limit: 1 });

		return row !== undefined;
	},

	/** Administrators with a second factor enrolled: the accounts that can still sign in while enforcement is on. */
	async countAdministratorsWithTwoFactor(): Promise<number> {
		return await getUsersRepository().count({ where: and(eq(users.table.role, "admin"), eq(users.table.twoFactorEnabled, true)) });
	},

	/** Administrators who are not currently blocked; a timed ban that has elapsed counts as active again. */
	async countActiveAdministrators(now: Date = new Date()): Promise<number> {
		return await getUsersRepository().count({
			where: and(
				eq(users.table.role, "admin"),
				or(eq(users.table.banned, false), and(isNotNull(users.table.banExpires), lte(users.table.banExpires, now))),
			),
		});
	},

	async findAllAdministrators(): Promise<UserRow[]> {
		return await getUsersRepository().selectMany({ where: eq(users.table.role, "admin") });
	},

	/** Role lookup for realtime fan-out — only admin ids among the given users. */
	async findAdminIdsByUserIds(userIds: readonly string[]): Promise<Set<string>> {
		if (userIds.length === 0) return new Set();

		// Chunked: the realtime fan-out passes one id per open connection, which can
		// exceed SQLite's per-statement variable limit on a busy instance.
		const rows = await mapChunked(
			[...userIds],
			async (idChunk) =>
				await getUsersRepository().selectMany({
					where: and(inArray(users.table.id, idChunk), eq(users.table.role, "admin")),
				}),
		);

		return new Set(rows.map((row) => row.id));
	},

	async promoteToAdmin(userId: string): Promise<void> {
		await getUsersRepository().update({ where: eq(users.table.id, userId), values: { role: "admin" } });
	},

	/**
	 * Removes one account outright; every owned row (sessions, accounts, profiles, playlists, …) follows its
	 * foreign-key cascade. First-run setup uses it only to undo an account it just created and could not promote,
	 * when no administrator session exists that could go through Better Auth's own removal.
	 */
	async deleteById(userId: string): Promise<void> {
		await getUsersRepository().delete({ where: eq(users.table.id, userId) });
	},

	/** Clears user-id references in non-audit tables that have no foreign key to `users`; audit rows stay intact. */
	async clearNonAuditUserReferences(userId: string): Promise<void> {
		const client = databaseFactory.getClient();
		const updates = [
			client.update(schema.systemSettings).set({ lastModifiedBy: null }).where(eq(schema.systemSettings.lastModifiedBy, userId)),
			client.update(schema.pluginGrants).set({ approvedBy: "deleted" }).where(eq(schema.pluginGrants.approvedBy, userId)),
			client
				.update(schema.registrationInvites)
				.set({ createdByUserId: null, consumedByUserId: null })
				.where(or(eq(schema.registrationInvites.createdByUserId, userId), eq(schema.registrationInvites.consumedByUserId, userId))),
			client.update(schema.updateHistory).set({ actorUserId: null }).where(eq(schema.updateHistory.actorUserId, userId)),
			client.update(schema.sessions).set({ impersonatedBy: null }).where(eq(schema.sessions.impersonatedBy, userId)),
		];
		for (const update of updates) await update;
	},

	/** Edits the stored block reason without re-banning: the account keeps its sessions' end state and ban expiry. */
	async updateBanReason(userId: string, banReason: string | null): Promise<void> {
		await getUsersRepository().update({ where: eq(users.table.id, userId), values: { banReason } });
	},

	async updateSessionPolicy(
		userId: string,
		values: { sessionLifetimeSeconds?: number | null; sessionIdleSeconds?: number | null },
	): Promise<void> {
		await getUsersRepository().update({ where: eq(users.table.id, userId), values });
	},

	/**
	 * Get a single user by a custom WHERE clause, with optional field projection.
	 */
	async findFirst<F extends string>(params: FindFirstReadParams<F>): Promise<SelectFields<UserRow, F> | undefined> {
		return await selectFirstWithFields(users, params);
	},
};

export const usersRepository = defineRepository(users, overrides);

/** Methods dispatch through the singleton: the lint rule forbids referencing the const before its definition. */
function getUsersRepository() {
	return usersRepository;
}
