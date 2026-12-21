import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { forEachChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { notificationDeliveries } from "@/integrations/drizzle-orm/schemas/notifications/notification-deliveries.schema";

export type NotificationDeliveryRow = typeof notificationDeliveries.$inferSelect;
export type NotificationDeliveryInsert = typeof notificationDeliveries.$inferInsert;
export type NotificationDeliveryChannel = NotificationDeliveryRow["channel"];

const deliveries = notificationDeliveries;

/**
 * The due-delivery page query, shared with the plan test so it pins the SQL that runs:
 * `notification_deliveries_status_next_idx` carries `id`, so the three-term order is read
 * straight from the index instead of a temp B-tree.
 */
export function dueDeliveriesQuery(
	client: DatabaseTransaction,
	now: Date,
	channels: readonly NotificationDeliveryChannel[],
	limit: number,
) {
	return client
		.select()
		.from(deliveries)
		.where(and(eq(deliveries.status, "pending"), inArray(deliveries.channel, [...channels]), lte(deliveries.nextAttemptAt, now)))
		.orderBy(asc(deliveries.nextAttemptAt), asc(deliveries.createdAt), asc(deliveries.id))
		.limit(limit);
}

/**
 * The idle-tick probe, shared with the plan test so it pins the SQL that runs:
 * `notification_deliveries_status_next_idx` starts with `(status, next_attempt_at)`,
 * so the first index entry answers it without reading the table.
 */
export function dueDeliveriesExistsQuery(client: DatabaseTransaction, now: Date) {
	return client
		.select({ one: sql`1` })
		.from(deliveries)
		.where(and(eq(deliveries.status, "pending"), lte(deliveries.nextAttemptAt, now)))
		.limit(1);
}

/**
 * The delayed-group page query, shared with the plan test so it pins the SQL that runs:
 * `notification_deliveries_channel_target_idx` carries `created_at` and `id`, so the
 * arrival order is read straight from the index instead of a temp B-tree.
 */
export function pendingGroupDeliveriesQuery(client: DatabaseTransaction, channel: "digest" | "queue", target: string, limit: number) {
	return client
		.select()
		.from(deliveries)
		.where(and(eq(deliveries.channel, channel), eq(deliveries.target, target), eq(deliveries.status, "pending")))
		.orderBy(asc(deliveries.createdAt), asc(deliveries.id))
		.limit(limit);
}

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

	/** Whether any pending delivery is due at `now`: the one covering-index probe an idle outbox tick runs. */
	async hasDue(now: Date): Promise<boolean> {
		const [row] = await dueDeliveriesExistsQuery(databaseFactory.getClient(), now);

		return row !== undefined;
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
		return await dueDeliveriesQuery(databaseFactory.getClient(), now, channels, limit);
	},

	/** Every pending row of one delayed group, in arrival order. */
	async listPendingForGroup(channel: "digest" | "queue", target: string, limit: number): Promise<NotificationDeliveryRow[]> {
		return await pendingGroupDeliveriesQuery(databaseFactory.getClient(), channel, target, limit);
	},

	/** Marks pending rows delivered (one counted attempt); rows no longer pending are left alone. */
	async complete(ids: readonly string[], at: Date, lastErrorCode: string | null = null): Promise<number> {
		return await completeRows(ids, at, lastErrorCode);
	},

	/**
	 * Marks delivered rows terminal with one UPDATE per `lastErrorCode` group, all stamped `at`: the same
	 * rows and SET values as completing each row on its own. A group whose UPDATE fails falls back to one
	 * UPDATE per row, so one bad row cannot force its whole group to be delivered again; the rows that
	 * still fail are returned (with their error) for the caller to schedule or surface, never swallowed.
	 */
	async completeGrouped(
		entries: ReadonlyArray<{ id: string; lastErrorCode: string | null }>,
		at: Date,
	): Promise<Array<{ id: string; error: unknown }>> {
		const groups = new Map<string | null, string[]>();
		for (const entry of entries) {
			const ids = groups.get(entry.lastErrorCode);
			if (ids) ids.push(entry.id);
			else groups.set(entry.lastErrorCode, [entry.id]);
		}

		const failures: Array<{ id: string; error: unknown }> = [];
		for (const [lastErrorCode, ids] of groups) {
			try {
				await notificationDeliveriesRepository.complete(ids, at, lastErrorCode);
			} catch {
				for (const id of ids) {
					try {
						await notificationDeliveriesRepository.complete([id], at, lastErrorCode);
					} catch (error) {
						failures.push({ id, error });
					}
				}
			}
		}

		return failures;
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
