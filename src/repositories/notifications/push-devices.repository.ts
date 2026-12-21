import { and, asc, eq, gt, inArray, isNull, lt, ne, notExists, or, sql } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { sessions } from "@/integrations/drizzle-orm/schemas/auth/auth.schema";
import { pushDevices } from "@/integrations/drizzle-orm/schemas/notifications/push-devices.schema";
import { DomainError } from "@/utils/errors/domain.errors";

export type PushDeviceRow = typeof pushDevices.$inferSelect;
export type PushDeviceInsert = typeof pushDevices.$inferInsert;
export type PushDeviceChanges = Partial<PushDeviceInsert>;

/** A device as the delivery path needs it: the row to update and the token to send to. */
export interface PushDeliveryTarget {
	id: string;
	token: string;
}

export const pushDevicesRepository = {
	async findByToken(token: string, tx?: DatabaseTransaction): Promise<PushDeviceRow | undefined> {
		const [row] = await databaseFactory.getClient({ tx }).select().from(pushDevices).where(eq(pushDevices.token, token)).limit(1);

		return row;
	},

	async findForUser(id: string, userId: string): Promise<PushDeviceRow | undefined> {
		const [row] = await databaseFactory
			.getClient()
			.select()
			.from(pushDevices)
			.where(and(eq(pushDevices.id, id), eq(pushDevices.userId, userId)))
			.limit(1);

		return row;
	},

	async countForUser(userId: string, tx?: DatabaseTransaction): Promise<number> {
		return await databaseFactory.getClient({ tx }).$count(pushDevices, eq(pushDevices.userId, userId));
	},

	/** The delivery targets of the listed device ids, for resolving queued push deliveries at drain time. */
	async findByIds(ids: readonly string[]): Promise<PushDeliveryTarget[]> {
		if (ids.length === 0) return [];

		return await mapChunked(
			[...ids],
			async (idChunk) =>
				await databaseFactory
					.getClient()
					.select({ id: pushDevices.id, token: pushDevices.token })
					.from(pushDevices)
					.where(inArray(pushDevices.id, idChunk))
					.orderBy(asc(pushDevices.id)),
		);
	},

	async listForUser(userId: string): Promise<PushDeviceRow[]> {
		return await databaseFactory
			.getClient()
			.select()
			.from(pushDevices)
			.where(eq(pushDevices.userId, userId))
			.orderBy(asc(pushDevices.createdAt), asc(pushDevices.id));
	},

	async insert(values: PushDeviceInsert, tx?: DatabaseTransaction): Promise<PushDeviceRow> {
		const [row] = await databaseFactory.getClient({ tx }).insert(pushDevices).values(values).returning();
		if (!row) throw new DomainError("internal", "Push device was not stored", { code: "notifications.push_device_save_failed" });

		return row;
	},

	async update(id: string, changes: PushDeviceChanges, tx?: DatabaseTransaction): Promise<PushDeviceRow | undefined> {
		const [row] = await databaseFactory.getClient({ tx }).update(pushDevices).set(changes).where(eq(pushDevices.id, id)).returning();

		return row;
	},

	/** Removes one device of one account. Returns whether a row was removed. */
	async deleteForUser(id: string, userId: string): Promise<boolean> {
		const deleted = await databaseFactory
			.getClient()
			.delete(pushDevices)
			.where(and(eq(pushDevices.id, id), eq(pushDevices.userId, userId)))
			.returning({ id: pushDevices.id });

		return deleted.length > 0;
	},

	/** Removes every device of the listed accounts. Returns how many were removed. */
	async deleteForUsers(userIds: readonly string[], tx?: DatabaseTransaction): Promise<number> {
		if (userIds.length === 0) return 0;

		const deleted = await databaseFactory
			.getClient({ tx })
			.delete(pushDevices)
			.where(inArray(pushDevices.userId, [...userIds]))
			.returning({ id: pushDevices.id });

		return deleted.length;
	},

	/** Removes the devices registered under one auth session. Returns how many were removed. */
	async deleteForSession(sessionId: string, tx?: DatabaseTransaction): Promise<number> {
		const deleted = await databaseFactory
			.getClient({ tx })
			.delete(pushDevices)
			.where(eq(pushDevices.sessionId, sessionId))
			.returning({ id: pushDevices.id });

		return deleted.length;
	},

	/** Removes the devices registered under any of the listed auth sessions. Returns how many were removed. */
	async deleteForSessions(sessionIds: readonly string[], tx?: DatabaseTransaction): Promise<number> {
		if (sessionIds.length === 0) return 0;

		const deleted = await databaseFactory
			.getClient({ tx })
			.delete(pushDevices)
			.where(inArray(pushDevices.sessionId, [...sessionIds]))
			.returning({ id: pushDevices.id });

		return deleted.length;
	},

	/**
	 * Removes a user's devices that do not belong to the caller's session: those bound to
	 * another ended session and legacy rows without a session binding. Returns how many were removed.
	 */
	async deleteOtherForUser(
		{ userId, currentSessionId }: { userId: string; currentSessionId: string },
		tx?: DatabaseTransaction,
	): Promise<number> {
		const deleted = await databaseFactory
			.getClient({ tx })
			.delete(pushDevices)
			.where(and(eq(pushDevices.userId, userId), or(isNull(pushDevices.sessionId), ne(pushDevices.sessionId, currentSessionId))))
			.returning({ id: pushDevices.id });

		return deleted.length;
	},

	async deleteById(id: string): Promise<void> {
		await databaseFactory.getClient().delete(pushDevices).where(eq(pushDevices.id, id));
	},

	/** Removes the listed devices in one statement. */
	async deleteByIds(ids: readonly string[]): Promise<void> {
		if (ids.length === 0) return;

		await databaseFactory
			.getClient()
			.delete(pushDevices)
			.where(inArray(pushDevices.id, [...ids]));
	},

	/**
	 * The devices a notification reaches: the account's devices registered for that profile when the notification
	 * is profile-scoped, and every device of the account otherwise.
	 */
	async listDeliveryTargets({ userId, profileId }: { userId: string; profileId?: string | undefined }): Promise<PushDeliveryTarget[]> {
		return await databaseFactory
			.getClient()
			.select({ id: pushDevices.id, token: pushDevices.token })
			.from(pushDevices)
			.where(and(eq(pushDevices.userId, userId), profileId ? eq(pushDevices.profileId, profileId) : undefined))
			.orderBy(asc(pushDevices.id));
	},

	/**
	 * The delivery devices of many accounts for one fan-out: one `IN` query per chunk instead of one
	 * SELECT per recipient. Rows keep their account and profile so the caller can group them; each
	 * account's rows stay in device-id order because an account's ids fall in a single chunk.
	 */
	async listDeliveryTargetsForUsers(
		userIds: readonly string[],
	): Promise<Array<PushDeliveryTarget & { userId: string; profileId: string | null }>> {
		if (userIds.length === 0) return [];

		return await mapChunked(
			[...userIds],
			async (idChunk) =>
				await databaseFactory
					.getClient()
					.select({ id: pushDevices.id, token: pushDevices.token, userId: pushDevices.userId, profileId: pushDevices.profileId })
					.from(pushDevices)
					.where(inArray(pushDevices.userId, idChunk))
					.orderBy(asc(pushDevices.id)),
		);
	},

	/**
	 * Counts failures in one statement: each listed device gains its ticket count and the shared stamp.
	 * Returns the count after the update for every listed device that still exists.
	 */
	async recordFailures(increments: ReadonlyMap<string, number>, at: Date): Promise<Array<{ id: string; failureCount: number }>> {
		if (increments.size === 0) return [];

		const cases = [...increments].map(([id, count]) => sql`WHEN ${id} THEN ${count}`);

		return await databaseFactory
			.getClient()
			.update(pushDevices)
			.set({
				failureCount: sql`${pushDevices.failureCount} + CASE ${pushDevices.id} ${sql.join(cases, sql` `)} ELSE 0 END`,
				lastFailureAt: at,
			})
			.where(inArray(pushDevices.id, [...increments.keys()]))
			.returning({ id: pushDevices.id, failureCount: pushDevices.failureCount });
	},

	/**
	 * Removes the devices no push can reach any more: those of an account with no live session, and those not registered
	 * since `seenBefore`. One statement; the live-session lookup uses the (user_id, expires_at) index. Returns how many were removed.
	 */
	async deleteStale({ seenBefore, now = new Date() }: { seenBefore: Date; now?: Date }): Promise<number> {
		const liveSession = databaseFactory
			.getClient()
			.select({ id: sessions.id })
			.from(sessions)
			.where(and(eq(sessions.userId, pushDevices.userId), gt(sessions.expiresAt, now)));
		const deleted = await databaseFactory
			.getClient()
			.delete(pushDevices)
			.where(or(lt(pushDevices.lastSeenAt, seenBefore), notExists(liveSession)))
			.returning({ id: pushDevices.id });

		return deleted.length;
	},

	/** Resets the failure counts after successful sends in one statement. Devices without failures are not written. */
	async clearFailures(ids: readonly string[]): Promise<void> {
		if (ids.length === 0) return;

		await databaseFactory
			.getClient()
			.update(pushDevices)
			.set({ failureCount: 0 })
			.where(and(inArray(pushDevices.id, [...ids]), gt(pushDevices.failureCount, 0)));
	},
};
