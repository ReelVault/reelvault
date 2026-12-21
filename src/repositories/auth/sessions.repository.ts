import type { PaginationQuery } from "@reelvault/sdk/common";
import { and, desc, eq, gt, gte, inArray, ne, type SQL, sql } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { createPageResponse, parsePagination } from "@/integrations/drizzle-orm/query/pagination.utils";
import { mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { pruneBefore } from "@/integrations/drizzle-orm/query/table-access/prune.utils";
import { findOffsetPage } from "@/integrations/drizzle-orm/query/table-access/reads.reader";

/** How a user's sessions have been used: the latest use, and how many sessions are still valid. */
export interface SessionActivity {
	lastActiveAt: Date | null;
	activeSessionCount: number;
}

/**
 * The age cutoffs of an account's session policy: a row older than its lifetime,
 * or idler than its idle window, can no longer resolve and is not "active".
 */
export interface SessionPolicyWindow {
	createdAfter: Date;
	updatedAfter: Date | null;
}

/** The rows that are still usable: unexpired by Better Auth and inside the account policy. */
function activeSessionWhere(userId: string, now: Date, policy?: SessionPolicyWindow) {
	const conditions = [eq(schema.sessions.userId, userId), gt(schema.sessions.expiresAt, now)];
	if (policy !== undefined) {
		conditions.push(gte(schema.sessions.createdAt, policy.createdAfter));
		if (policy.updatedAfter !== null) conditions.push(gte(schema.sessions.updatedAt, policy.updatedAfter));
	}

	return and(...conditions);
}

/** Whole-second bound of an inclusive millisecond comparison: stored timestamps are whole seconds. */
function inclusiveSeconds(date: Date): number {
	return Math.ceil(date.getTime() / 1000);
}

/**
 * The per-account policy window as a CASE over the session's user. The cutoffs are
 * resolved by the service (the one policy source), so SQL only compares them; a user
 * without an entry is unrestricted, matching the resolver's rule.
 */
function policyWindowCase(policyByUser: ReadonlyMap<string, SessionPolicyWindow>): SQL {
	const branches = [...policyByUser].map(([userId, policy]) => {
		const withinIdle =
			policy.updatedAfter === null ? sql`1` : sql`${schema.sessions.updatedAt} >= ${inclusiveSeconds(policy.updatedAfter)}`;

		return sql`when ${userId} then ${schema.sessions.createdAt} >= ${inclusiveSeconds(policy.createdAfter)} and ${withinIdle}`;
	});

	return sql`case ${schema.sessions.userId} ${sql.join(branches, sql` `)} else 1 end`;
}

/** Sums the sessions still usable at `now`: unexpired, and inside the account's policy window when given. */
function activeSessionCountSum(policyByUser: ReadonlyMap<string, SessionPolicyWindow> | undefined, now: Date): SQL<number> {
	const live = sql`${schema.sessions.expiresAt} > ${Math.floor(now.getTime() / 1000)}`;
	const policy = policyByUser === undefined || policyByUser.size === 0 ? undefined : policyWindowCase(policyByUser);
	const active = policy === undefined ? live : sql`${live} and ${policy}`;

	return sql<number>`sum(case when ${active} then 1 else 0 end)`.mapWith(Number);
}

export const sessionsRepository = {
	table: schema.sessions,

	async findActivePageByUserId(userId: string, query?: PaginationQuery, policy?: SessionPolicyWindow) {
		const pagination = parsePagination(query ?? {});
		const now = new Date();
		const where = activeSessionWhere(userId, now, policy);
		// The count only depends on userId and the policy window (expiry is a rolling window) — the 10 s
		// cache matches every other paginated list; sessions expire at minute scale.
		const { data, total } = await findOffsetPage({
			access: { tableName: "sessions_active", primaryKeyColumn: sessionsRepository.table.id },
			where,
			orderBy: desc(sessionsRepository.table.createdAt),
			limit: pagination.limit,
			offset: pagination.offset,
			countKey: { userId },
			findMany: async (page) =>
				await databaseFactory
					.getClient()
					.select({
						id: sessionsRepository.table.id,
						ipAddress: sessionsRepository.table.ipAddress,
						userAgent: sessionsRepository.table.userAgent,
						createdAt: sessionsRepository.table.createdAt,
						updatedAt: sessionsRepository.table.updatedAt,
						expiresAt: sessionsRepository.table.expiresAt,
					})
					.from(sessionsRepository.table)
					.where(page.where)
					.orderBy(page.orderBy)
					.limit(page.limit)
					.offset(page.offset),
			count: () => sessionsRepository.countActiveByUserId(userId, policy, now),
		});

		return createPageResponse({ total, pagination, data });
	},

	/** Ids of a user's unexpired sessions, for targeting revocation events before the rows are deleted. */
	async findIdsByUserId(userId: string): Promise<string[]> {
		const rows = await databaseFactory
			.getClient()
			.select({ id: sessionsRepository.table.id })
			.from(sessionsRepository.table)
			.where(and(eq(sessionsRepository.table.userId, userId), gt(sessionsRepository.table.expiresAt, new Date())));

		return rows.map((row) => row.id);
	},

	/** The user's session row for policy checks, or undefined when the user has no such session. */
	async findForUser({ userId, sessionId }: { userId: string; sessionId: string }) {
		const [row] = await databaseFactory
			.getClient()
			.select({
				id: sessionsRepository.table.id,
				createdAt: sessionsRepository.table.createdAt,
				updatedAt: sessionsRepository.table.updatedAt,
				expiresAt: sessionsRepository.table.expiresAt,
			})
			.from(sessionsRepository.table)
			.where(and(eq(sessionsRepository.table.id, sessionId), eq(sessionsRepository.table.userId, userId)))
			.limit(1);

		return row;
	},

	/** Marks one session as used now; the idle timeout measures from this timestamp. */
	async touchActivity({ userId, sessionId, at }: { userId: string; sessionId: string; at: Date }): Promise<void> {
		await databaseFactory
			.getClient()
			.update(sessionsRepository.table)
			.set({ updatedAt: at })
			.where(and(eq(sessionsRepository.table.id, sessionId), eq(sessionsRepository.table.userId, userId)));
	},

	async countActiveByUserId(userId: string, policy?: SessionPolicyWindow, now: Date = new Date()): Promise<number> {
		return await databaseFactory.getClient().$count(sessionsRepository.table, activeSessionWhere(userId, now, policy));
	},

	/** Ids of the user's unexpired sessions, newest first, for enforcing the per-account session cap. */
	async findActiveIdsByUserId(userId: string, now: Date = new Date()): Promise<string[]> {
		const rows = await databaseFactory
			.getClient()
			.select({ id: sessionsRepository.table.id })
			.from(sessionsRepository.table)
			.where(and(eq(sessionsRepository.table.userId, userId), gt(sessionsRepository.table.expiresAt, now)))
			.orderBy(desc(sessionsRepository.table.createdAt), desc(sessionsRepository.table.id));

		return rows.map((row) => row.id);
	},

	/** The owner of a session, or `undefined` when no such session exists. */
	async findUserIdById(sessionId: string): Promise<string | undefined> {
		const [session] = await databaseFactory
			.getClient()
			.select({ userId: sessionsRepository.table.userId })
			.from(sessionsRepository.table)
			.where(eq(sessionsRepository.table.id, sessionId))
			.limit(1);

		return session?.userId;
	},

	/** Backfills client metadata a Better Auth-created session row left empty. */
	async updateClientMetadata(input: {
		sessionId: string;
		userId: string;
		ipAddress?: string | undefined;
		userAgent?: string | undefined;
	}): Promise<void> {
		const values: { ipAddress?: string; userAgent?: string } = {};
		if (input.ipAddress !== undefined) values.ipAddress = input.ipAddress;
		if (input.userAgent !== undefined) values.userAgent = input.userAgent;
		if (Object.keys(values).length === 0) return;

		await databaseFactory
			.getClient()
			.update(sessionsRepository.table)
			.set(values)
			.where(and(eq(sessionsRepository.table.id, input.sessionId), eq(sessionsRepository.table.userId, input.userId)));
	},

	async findTokenByIdAndUserId({ sessionId, userId }: { sessionId: string; userId: string }): Promise<string | undefined> {
		const [session] = await databaseFactory
			.getClient()
			.select({ token: sessionsRepository.table.token })
			.from(sessionsRepository.table)
			.where(and(eq(sessionsRepository.table.id, sessionId), eq(sessionsRepository.table.userId, userId)))
			.limit(1);

		return session?.token;
	},

	/** The listed session rows with their account's policy columns, for deciding whether a stream's session still lives. */
	async findValidityByIds(ids: readonly string[]): Promise<
		Array<{
			id: string;
			createdAt: Date;
			updatedAt: Date;
			expiresAt: Date;
			sessionLifetimeSeconds: number | null;
			sessionIdleSeconds: number | null;
		}>
	> {
		if (ids.length === 0) return [];

		return await mapChunked(
			[...ids],
			async (idChunk) =>
				await databaseFactory
					.getClient()
					.select({
						id: sessionsRepository.table.id,
						createdAt: sessionsRepository.table.createdAt,
						updatedAt: sessionsRepository.table.updatedAt,
						expiresAt: sessionsRepository.table.expiresAt,
						sessionLifetimeSeconds: schema.users.sessionLifetimeSeconds,
						sessionIdleSeconds: schema.users.sessionIdleSeconds,
					})
					.from(sessionsRepository.table)
					.innerJoin(schema.users, eq(sessionsRepository.table.userId, schema.users.id))
					.where(inArray(sessionsRepository.table.id, idChunk)),
		);
	},

	/** Drops sessions that can no longer authenticate anything; Better Auth removes them only on reuse. */
	async deleteExpired(now: Date = new Date()): Promise<number> {
		return await pruneBefore({
			table: sessionsRepository.table,
			column: sessionsRepository.table.expiresAt,
			idColumn: sessionsRepository.table.id,
			cutoff: now,
		});
	},

	/** Ends every session of the user except the caller's; returns the ids of the unexpired sessions ended, for revocation events. Expired rows are deleted too but not returned: they can no longer authenticate, so no socket is told about them. */
	async deleteOtherSessions(
		{ userId, currentSessionId }: { userId: string; currentSessionId: string },
		tx?: DatabaseTransaction,
	): Promise<string[]> {
		const now = new Date();
		const deleted = await databaseFactory
			.getClient({ tx })
			.delete(sessionsRepository.table)
			.where(and(eq(sessionsRepository.table.userId, userId), ne(sessionsRepository.table.id, currentSessionId)))
			.returning({ id: sessionsRepository.table.id, expiresAt: sessionsRepository.table.expiresAt });

		return deleted.filter((row) => row.expiresAt > now).map((row) => row.id);
	},

	/**
	 * Activity per user in one aggregated query (one row per user); users without
	 * sessions are absent from the map. With `policyByUser`, a session counts as
	 * active only while it is also inside that account's policy window, the same
	 * rule the session resolver enforces.
	 */
	async findActivitySummaryByUserIds(
		userIds: readonly string[],
		policyByUser?: ReadonlyMap<string, SessionPolicyWindow>,
		now: Date = new Date(),
	): Promise<Map<string, SessionActivity>> {
		const summary = new Map<string, SessionActivity>();
		if (userIds.length === 0) return summary;

		const rows = await databaseFactory
			.getClient()
			.select({
				userId: sessionsRepository.table.userId,
				lastActiveSeconds: sql<number | null>`max(${sessionsRepository.table.updatedAt})`.mapWith(Number),
				activeSessionCount: activeSessionCountSum(policyByUser, now),
			})
			.from(sessionsRepository.table)
			.where(inArray(sessionsRepository.table.userId, [...userIds]))
			.groupBy(sessionsRepository.table.userId);

		for (const row of rows) {
			summary.set(row.userId, {
				lastActiveAt: row.lastActiveSeconds === null ? null : new Date(row.lastActiveSeconds * 1000),
				activeSessionCount: row.activeSessionCount,
			});
		}

		return summary;
	},

	/** Ends one session of a user; false when the user has no such session. */
	async deleteForUser({ userId, sessionId }: { userId: string; sessionId: string }, tx?: DatabaseTransaction): Promise<boolean> {
		const deleted = await databaseFactory
			.getClient({ tx })
			.delete(sessionsRepository.table)
			.where(and(eq(sessionsRepository.table.id, sessionId), eq(sessionsRepository.table.userId, userId)))
			.returning({ id: sessionsRepository.table.id });

		return deleted.length > 0;
	},

	/** Ends the listed sessions of one user; returns the ids actually deleted. */
	async deleteByIdsForUser(
		{ userId, sessionIds }: { userId: string; sessionIds: readonly string[] },
		tx?: DatabaseTransaction,
	): Promise<string[]> {
		if (sessionIds.length === 0) return [];

		const deleted = await databaseFactory
			.getClient({ tx })
			.delete(sessionsRepository.table)
			.where(and(eq(sessionsRepository.table.userId, userId), inArray(sessionsRepository.table.id, [...sessionIds])))
			.returning({ id: sessionsRepository.table.id });

		return deleted.map((row) => row.id);
	},

	/** Ends every session of the listed users; returns how many were ended. */
	async deleteForUsers(userIds: readonly string[], tx?: DatabaseTransaction): Promise<number> {
		if (userIds.length === 0) return 0;

		const deleted = await databaseFactory
			.getClient({ tx })
			.delete(sessionsRepository.table)
			.where(inArray(sessionsRepository.table.userId, [...userIds]))
			.returning({ id: sessionsRepository.table.id });

		return deleted.length;
	},

	async deleteAllForUser(userId: string): Promise<void> {
		await databaseFactory.getClient().delete(sessionsRepository.table).where(eq(sessionsRepository.table.userId, userId));
	},
};
