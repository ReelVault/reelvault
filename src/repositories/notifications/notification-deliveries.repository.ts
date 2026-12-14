import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { forEachChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { notificationDeliveries } from "@/integrations/drizzle-orm/schemas/notifications/notification-deliveries.schema";

export type NotificationDeliveryRow = typeof notificationDeliveries.$inferSelect;
export type NotificationDeliveryInsert = typeof notificationDeliveries.$inferInsert;
export type NotificationDeliveryChannel = NotificationDeliveryRow["channel"];

const deliveries = notificationDeliveries;

/** Inserts delivery rows, ignoring a row whose `(notificationId, channel, target)` is already queued (idempotent enqueue). */
async function insertRows(values: readonly NotificationDeliveryInsert[], tx?: DatabaseTransaction): Promise<void> {
	if (values.length === 0) return;

	await forEachChunked(values, async (chunk) => {
		await databaseFactory.getClient({ tx }).insert(deliveries).values(chunk).onConflictDoNothing();
	});
}

async function completeRows(ids: readonly string[], at: Date, lastErrorCode: string | null, tx?: DatabaseTransaction): Promise<number> {
	if (ids.length === 0) return 0;

	let completed = 0;
	await forEachChunked(ids, async (idChunk) => {
		const rows = await databaseFactory
			.getClient({ tx })
			.update(deliveries)
			.set({
				status: "delivered",
				attempt: sql`${deliveries.attempt} + 1`,
				lastErrorCode,
				updatedAt: at,
			})
			.where(and(inArray(deliveries.id, idChunk), eq(deliveries.status, "pending")))
			.returning({ id: deliveries.id });
		completed += rows.length;
	});

	return completed;
}

export const notificationDeliveriesRepository = {
	async insertBatch(values: readonly NotificationDeliveryInsert[], tx?: DatabaseTransaction): Promise<void> {
		await insertRows(values, tx);
	},

	/**
	 * Inserts rows and completes the listed deliveries in one transaction, so a delayed digest/queue item is
	 * retired only together with the external deliveries its flush created.
	 */
	async insertBatchCompleting(values: readonly NotificationDeliveryInsert[], completeIds: readonly string[], at: Date): Promise<void> {
		await databaseFactory.transaction(async (tx) => {
			await insertRows(values, tx);
			await completeRows(completeIds, at, null, tx);
		});
	},

	/** Pending deliveries due at `now` on the given channels, oldest window first. */
	async listDue({
		now,
		channels,
		limit,
	}: {
		now: Date;
		channels: readonly NotificationDeliveryChannel[];
		limit: number;
	}): Promise<NotificationDeliveryRow[]> {
		return await databaseFactory
			.getClient()
			.select()
			.from(deliveries)
			.where(and(eq(deliveries.status, "pending"), inArray(deliveries.channel, [...channels]), lte(deliveries.nextAttemptAt, now)))
			.orderBy(asc(deliveries.nextAttemptAt), asc(deliveries.createdAt), asc(deliveries.id))
			.limit(limit);
	},

	/** Every pending row of one delayed group, in arrival order. */
	async listPendingForGroup(channel: "digest" | "queue", target: string, limit: number): Promise<NotificationDeliveryRow[]> {
		return await databaseFactory
			.getClient()
			.select()
			.from(deliveries)
			.where(and(eq(deliveries.channel, channel), eq(deliveries.target, target), eq(deliveries.status, "pending")))
			.orderBy(asc(deliveries.createdAt), asc(deliveries.id))
			.limit(limit);
	},

	/** Marks pending rows delivered (one counted attempt); rows no longer pending are left alone. */
	async complete(ids: readonly string[], at: Date, lastErrorCode: string | null = null): Promise<number> {
		return await completeRows(ids, at, lastErrorCode);
	},

	/**
	 * Schedules one pending row's next attempt with its bounded backoff, or retires it as `failed` once the
	 * attempt budget is spent. A row that is no longer pending (a group flush completed it) is left alone.
	 */
	async scheduleRetry(
		id: string,
		input: { attempt: number; nextAttemptAt: Date; lastErrorCode: string; status: "pending" | "failed"; at: Date },
	): Promise<void> {
		await databaseFactory
			.getClient()
			.update(deliveries)
			.set({
				attempt: input.attempt,
				nextAttemptAt: input.nextAttemptAt,
				lastErrorCode: input.lastErrorCode,
				status: input.status,
				updatedAt: input.at,
			})
			.where(and(eq(deliveries.id, id), eq(deliveries.status, "pending")));
	},

	/** Returns every failed delivery to pending with a fresh attempt budget; returns how many were replayed. */
	async replayFailed(now: Date): Promise<number> {
		const rows = await databaseFactory
			.getClient()
			.update(deliveries)
			.set({ status: "pending", attempt: 0, nextAttemptAt: now, lastErrorCode: null, updatedAt: now })
			.where(eq(deliveries.status, "failed"))
			.returning({ id: deliveries.id });

		return rows.length;
	},
};
