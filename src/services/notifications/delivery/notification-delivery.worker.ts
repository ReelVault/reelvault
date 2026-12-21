import { systemSettingsStore } from "@/config/system-settings.store";
import type { NotificationDeliveryPayload } from "@/integrations/drizzle-orm/schemas/notifications/notification-deliveries.schema";
import {
	notificationDeliveriesRepository,
	type NotificationDeliveryInsert,
	type NotificationDeliveryRow,
} from "@/repositories/notifications/notification-deliveries.repository";
import { notificationsRepository } from "@/repositories/notifications/notifications.repository";
import { type PushDeliveryTarget, pushDevicesRepository } from "@/repositories/notifications/push-devices.repository";
import type { BufferedNotification, NotificationEvent } from "@/services/notifications/core/notification-event.utils";
import type { DeliveryDecision } from "@/services/notifications/delivery/notification-delivery.policy";
import { dispatchWebhook, webhookRoutedForType } from "@/services/notifications/delivery/notification-webhook.service";
import { categoryForNotification, type NotificationCategory } from "@/services/notifications/preferences/notification-categories.policy";
import { sendPushMessages } from "@/services/notifications/push/push-delivery.service";
import { detachCatching, mapConcurrent } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { sanitizeLogValue } from "@/utils/logging/sanitize.utils";

const logger = createLogger("NotificationDeliveryWorker");

/** Attempts one delivery gets before it is parked as `failed` for a manual replay. */
export const DELIVERY_MAX_ATTEMPTS = 5;
/** First retry waits this long; each later retry doubles it. */
export const DELIVERY_BASE_BACKOFF_MS = 30_000;
/** No retry waits longer than this. */
export const DELIVERY_MAX_BACKOFF_MS = 3_600_000;
/** How often the background poller looks for due deliveries while the server runs. */
export const DELIVERY_POLL_INTERVAL_MS = 5_000;
/** Most items one digest window folds into a single notification. */
export const MAX_DIGEST_ITEMS_PER_KEY = 1_000;

const DRAIN_BATCH_SIZE = 500;
const DRAIN_MAX_PASSES = 4;
/** Webhook recipients delivered at once; one recipient's own deliveries stay ordered. */
const WEBHOOK_DELIVERY_CONCURRENCY = 4;
const PUSH_REQUEST_FAILED_CODE = "notifications.push_request_failed";
const PUSH_DELIVERY_FAILED_CODE = "notifications.push_delivery_failed";
const WEBHOOK_DELIVERY_FAILED_CODE = "notifications.webhook_delivery_failed";
const DEVICE_NOT_REGISTERED_CODE = "DeviceNotRegistered";

export type { BufferedNotification };

/** The group key one delayed delivery belongs to, shared by every row of a window. */
export function deliveryGroupTarget(
	source: { userId: string; profileId?: string | undefined; category: string },
	action: "digest" | "queue",
): string {
	return `${source.userId}:${source.profileId ?? ""}:${source.category}:${action}`;
}

/** Bounded exponential backoff after `attemptsMade` failures: base doubling per failure, capped. */
export function deliveryBackoffMs(attemptsMade: number): number {
	const exponent = Math.max(0, attemptsMade - 1);

	return Math.min(DELIVERY_BASE_BACKOFF_MS * 2 ** exponent, DELIVERY_MAX_BACKOFF_MS);
}

function toBufferedNotification(event: NotificationEvent, category: NotificationCategory): BufferedNotification {
	return {
		id: event.id,
		userId: event.userId,
		...(event.profileId === undefined ? {} : { profileId: event.profileId }),
		category,
		type: event.type,
		title: event.title,
		message: event.message,
		link: event.link,
		data: event.data,
		...(event.sourcePluginId === undefined ? {} : { sourcePluginId: event.sourcePluginId }),
		itemKey: event.id,
		label: event.title,
	};
}

/** Rebuilds the buffered item a delayed row carries; its category is recomputed from type and source. */
function bufferedFromPayload(payload: NotificationDeliveryPayload): BufferedNotification {
	const category = categoryForNotification(payload.type, payload.sourcePluginId ?? null);
	const event: NotificationEvent = {
		id: payload.id,
		userId: payload.userId,
		profileId: payload.profileId,
		type: payload.type,
		title: payload.title,
		message: payload.message,
		link: payload.link,
		data: payload.data,
		sourcePluginId: payload.sourcePluginId,
	};

	return toBufferedNotification(event, category);
}

/**
 * The delivery rows one created notification queues, built before its insert so the rows commit in the same
 * transaction: one delayed row for a digest/queue decision, otherwise one push row per target device plus the
 * webhook row when routed. A dropped notification queues nothing.
 */
export function buildDeliveryRows(input: {
	event: NotificationEvent;
	decision: DeliveryDecision;
	pushTargets: readonly PushDeliveryTarget[];
	webhookRouted: boolean;
	now: Date;
}): NotificationDeliveryInsert[] {
	const { event, decision, now } = input;
	if (decision.action === "drop") return [];

	if (decision.action === "digest" || decision.action === "queue") {
		const item = toBufferedNotification(event, categoryForNotification(event.type, event.sourcePluginId ?? null));

		return [
			{
				notificationId: event.id,
				channel: decision.action,
				target: deliveryGroupTarget(item, decision.action),
				payload: item,
				attempt: 0,
				nextAttemptAt: new Date(now.getTime() + Math.max(1, decision.delayMs)),
				status: "pending",
				lastErrorCode: null,
			},
		];
	}

	const rows: NotificationDeliveryInsert[] = input.pushTargets.map((device) => ({
		notificationId: event.id,
		channel: "push",
		target: device.id,
		payload: null,
		attempt: 0,
		nextAttemptAt: now,
		status: "pending",
		lastErrorCode: null,
	}));
	if (input.webhookRouted) {
		rows.push({
			notificationId: event.id,
			channel: "webhook",
			target: "webhook",
			payload: null,
			attempt: 0,
			nextAttemptAt: now,
			status: "pending",
			lastErrorCode: null,
		});
	}

	return rows;
}

/**
 * Loads one recipient's push devices for queueing, or none while push is off or the read fails — a failed
 * device read must never fail the notification write that carries these rows.
 */
export async function loadPushTargetsForRecipient(input: {
	userId: string;
	profileId?: string | undefined;
	type: string;
}): Promise<PushDeliveryTarget[]> {
	if (!systemSettingsStore.get("notifications.pushEnabled")) return [];

	try {
		return await pushDevicesRepository.listDeliveryTargets({ userId: input.userId, profileId: input.profileId });
	} catch (error) {
		logger.warn("Could not load push devices for a notification", { error: sanitizeLogValue(error), type: input.type });

		return [];
	}
}

/**
 * The outbox rows one stored notification queues, with its push devices and webhook routing resolved: nothing
 * for a dropped notification, one delayed row for a digest/quiet-hours decision, otherwise one push row per
 * reached device plus the webhook row when routed. Push follows the realtime rule: a type the profile muted
 * reaches no device.
 */
export async function buildDeliveriesForEvent(input: {
	event: NotificationEvent;
	decision: DeliveryDecision;
	mutedTypes: readonly string[];
	now: Date;
}): Promise<NotificationDeliveryInsert[]> {
	const { event, decision, mutedTypes, now } = input;
	if (decision.action === "drop") return [];
	if (decision.action !== "deliver") return buildDeliveryRows({ event, decision, pushTargets: [], webhookRouted: false, now });

	let pushTargets: PushDeliveryTarget[] = [];
	if (!mutedTypes.includes(event.type)) {
		pushTargets = await loadPushTargetsForRecipient({ userId: event.userId, profileId: event.profileId, type: event.type });
	}

	return buildDeliveryRows({
		event,
		decision,
		pushTargets,
		webhookRouted: webhookRoutedForType(event.type, event.sourcePluginId ?? null),
		now,
	});
}

/** The flush work the notification service owns: publishing a digest window or a quiet-hours window. */
export interface NotificationDeliveryHandlers {
	publishDigestGroup(items: readonly BufferedNotification[], deliveryIds: readonly string[]): Promise<void>;
	publishQueuedItems(items: readonly BufferedNotification[], deliveryIds: readonly string[]): Promise<void>;
}

function errorCodeOf(error: unknown, fallback: string): string {
	return error instanceof DomainError ? error.code : fallback;
}

function retryPlan(
	row: NotificationDeliveryRow,
	error: unknown,
	now: Date,
	fallbackCode: string,
): { attempt: number; nextAttemptAt: Date; lastErrorCode: string; status: "pending" | "failed"; at: Date } {
	const attempt = row.attempt + 1;

	return {
		attempt,
		nextAttemptAt: new Date(now.getTime() + deliveryBackoffMs(attempt)),
		lastErrorCode: errorCodeOf(error, fallbackCode),
		status: attempt >= DELIVERY_MAX_ATTEMPTS ? "failed" : "pending",
		at: now,
	};
}

type NotificationRow = NonNullable<Awaited<ReturnType<typeof notificationsRepository.findById>>>;

function eventFromNotificationRow(row: NotificationRow): NotificationEvent {
	return {
		id: row.id,
		userId: row.userId,
		profileId: row.profileId ?? undefined,
		type: row.type,
		title: row.title,
		message: row.message,
		link: row.link,
		data: row.data,
		sourcePluginId: row.sourcePluginId,
	};
}

/**
 * Runs `run` over every item, strictly in input order within one key and up to
 * `concurrency` keys at once. A key's next item starts only after the previous
 * one settled, so one recipient's events never overtake each other.
 */
async function runKeyedInOrder<T>(
	items: readonly T[],
	keyOf: (item: T) => string,
	concurrency: number,
	run: (item: T) => Promise<void>,
): Promise<void> {
	const lanes = new Map<string, T[]>();
	for (const item of items) {
		const key = keyOf(item);
		const lane = lanes.get(key);
		if (lane) lane.push(item);
		else lanes.set(key, [item]);
	}

	await mapConcurrent([...lanes.values()], concurrency, async (lane) => {
		for (const item of lane) await run(item);
	});
}

/**
 * Drains the durable delivery outbox: due digest/queue groups publish through the service handlers, due
 * webhook rows are sent one by one, and due push rows are sent in Expo batches. A transient failure schedules
 * the row's next attempt with bounded exponential backoff; after `DELIVERY_MAX_ATTEMPTS` the row parks as
 * `failed`, visible in the table and returnable to pending by `replayFailed`. One drain at a time per process
 * (the single-instance lock keeps it that way across restarts), and a completed row is never sent again, which
 * is the per-channel idempotency the unique `(notificationId, channel, target)` index backs up at enqueue.
 */
export class NotificationDeliveryWorker {
	private readonly handlers: NotificationDeliveryHandlers;
	private timer: ReturnType<typeof setInterval> | undefined;
	private draining: Promise<void> | undefined;
	/** The instant the drain in flight is working to; a caller asking for a later one extends the loop. */
	private drainingNow: Date | undefined;
	/** Set by stop() before it awaits the drain in flight, so a late nudge cannot start a detached drain past shutdown. */
	private stopped = false;

	constructor(handlers: NotificationDeliveryHandlers) {
		this.handlers = handlers;
	}

	/** Starts the background poller and drains immediately, so rows a restart left behind go out without waiting. */
	start(): void {
		this.stopped = false;
		if (this.timer) return;
		this.timer = setInterval(() => this.nudge(), DELIVERY_POLL_INTERVAL_MS);
		this.timer.unref();
		this.nudge();
	}

	/** Stops the poller and waits for the drain in flight; rows not yet sent stay pending for the next start. */
	async stop(): Promise<void> {
		this.stopped = true;
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		await this.draining;
	}

	/** Fire-and-forget drain after new rows are queued; joins the drain already running when there is one. */
	nudge(): void {
		if (this.stopped) return;
		detachCatching(this.drainDue(), (error) => {
			logger.warn("Notification delivery drain failed", { error: sanitizeLogValue(error) });
		});
	}

	/** Returns every parked failed delivery to pending with a fresh attempt budget and drains what is due. */
	async replayFailed(now: Date = new Date()): Promise<number> {
		const replayed = await notificationDeliveriesRepository.replayFailed(now);
		if (replayed > 0) this.nudge();

		return replayed;
	}

	/**
	 * Sends everything due at `now`. A caller that arrives mid-drain awaits that same drain; when it asks
	 * for a later instant than the drain is working to, the loop runs again at that instant before resolving.
	 */
	async drainDue(now: Date = new Date()): Promise<void> {
		if (this.draining) {
			if (this.drainingNow && now.getTime() > this.drainingNow.getTime()) this.drainingNow = now;

			return await this.draining;
		}
		this.drainingNow = now;
		this.draining = this.drainLoop();
		try {
			await this.draining;
		} finally {
			this.draining = undefined;
			this.drainingNow = undefined;
		}
	}

	private async drainLoop(): Promise<void> {
		try {
			for (;;) {
				const now = this.drainingNow ?? new Date();
				for (let pass = 0; pass < DRAIN_MAX_PASSES; pass++) {
					if (!(await this.drainPass(now))) break;
				}
				if (this.drainingNow === now) return;
			}
		} catch (error) {
			logger.warn("Notification delivery drain failed", { error: sanitizeLogValue(error) });
		}
	}

	private async drainPass(now: Date): Promise<boolean> {
		// One covering-index probe: a tick with nothing due skips every due-page query instead of
		// asking digest, queue, webhook (and push) separately. A due row of any channel opens the tick.
		if (!(await notificationDeliveriesRepository.hasDue(now))) return false;
		let progressed = false;
		if (await this.drainDelayed("digest", now)) progressed = true;
		if (await this.drainDelayed("queue", now)) progressed = true;
		if (await this.drainWebhooks(now)) progressed = true;
		if (await this.drainPushes(now)) progressed = true;

		return progressed;
	}

	private async drainDelayed(channel: "digest" | "queue", now: Date): Promise<boolean> {
		const due = await notificationDeliveriesRepository.listDue({ now, channels: [channel], limit: DRAIN_BATCH_SIZE });
		if (due.length === 0) return false;

		for (const target of new Set(due.map((row) => row.target))) {
			await this.drainGroup(channel, target, now);
		}

		return true;
	}

	private async drainGroup(channel: "digest" | "queue", target: string, now: Date): Promise<void> {
		const rows = await notificationDeliveriesRepository.listPendingForGroup(channel, target, MAX_DIGEST_ITEMS_PER_KEY);
		if (rows.length === 0) return;

		const items = rows.flatMap((row) => (row.payload ? [bufferedFromPayload(row.payload)] : []));
		const ids = rows.map((row) => row.id);
		try {
			if (channel === "digest") await this.handlers.publishDigestGroup(items, ids);
			else await this.handlers.publishQueuedItems(items, ids);
		} catch (error) {
			const fallback = channel === "digest" ? "notifications.digest_failed" : "notifications.queue_failed";
			logger.warn(channel === "digest" ? "Could not deliver a notification digest" : "Could not deliver queued notifications", {
				error: sanitizeLogValue(error),
				count: rows.length,
			});
			for (const row of rows) {
				await notificationDeliveriesRepository.scheduleRetry(row.id, retryPlan(row, error, now, fallback));
			}
		}
	}

	private async notificationsById(ids: readonly string[]): Promise<Map<string, NotificationRow>> {
		const unique = [...new Set(ids)];
		if (unique.length === 0) return new Map();

		const rows = await notificationsRepository.findByIds({ ids: unique });

		return new Map(rows.map((row) => [row.id, row]));
	}

	private async drainWebhooks(now: Date): Promise<boolean> {
		const rows = await notificationDeliveriesRepository.listDue({ now, channels: ["webhook"], limit: DRAIN_BATCH_SIZE });
		if (rows.length === 0) return false;

		const notifications = await this.notificationsById(rows.map((row) => row.notificationId));
		const completed: NotificationDeliveryRow[] = [];
		const dispatchedIds = new Set<string>();
		// One lane per recipient: deliveries to the same endpoint stay in arrival
		// order, while a slow endpoint no longer holds up another one's queue.
		// awaits: sequential — the terminal update groups the rows every dispatch settled.
		await runKeyedInOrder(
			rows,
			(row) => row.target,
			WEBHOOK_DELIVERY_CONCURRENCY,
			async (row) => await this.dispatchWebhookRow(row, notifications.get(row.notificationId), completed, dispatchedIds, now),
		);
		const failures = await notificationDeliveriesRepository.completeGrouped(
			completed.map((row) => ({ id: row.id, lastErrorCode: null })),
			now,
		);
		if (failures.length > 0) {
			const rowById = new Map(completed.map((row) => [row.id, row]));
			let missingFailure: { error: unknown } | undefined;
			for (const failure of failures) {
				const row = rowById.get(failure.id);
				if (!row) continue;
				if (dispatchedIds.has(row.id)) {
					logger.warn("Notification webhook delivery failed", {
						error: sanitizeLogValue(failure.error),
						type: notifications.get(row.notificationId)?.type,
					});
					await notificationDeliveriesRepository.scheduleRetry(row.id, retryPlan(row, failure.error, now, WEBHOOK_DELIVERY_FAILED_CODE));
				} else {
					missingFailure ??= { error: failure.error };
				}
			}
			if (missingFailure) throw missingFailure.error;
		}

		return true;
	}

	/** Delivers one due webhook row, recording or rescheduling its outcome; lanes share the outcome collections. */
	private async dispatchWebhookRow(
		row: NotificationDeliveryRow,
		notification: NotificationRow | undefined,
		completed: NotificationDeliveryRow[],
		dispatchedIds: Set<string>,
		now: Date,
	): Promise<void> {
		if (!notification) {
			completed.push(row);

			return;
		}
		try {
			await dispatchWebhook(eventFromNotificationRow(notification));
			completed.push(row);
			dispatchedIds.add(row.id);
		} catch (error) {
			logger.warn("Notification webhook delivery failed", { error: sanitizeLogValue(error), type: notification.type });
			await notificationDeliveriesRepository.scheduleRetry(row.id, retryPlan(row, error, now, WEBHOOK_DELIVERY_FAILED_CODE));
		}
	}

	private async drainPushes(now: Date): Promise<boolean> {
		if (!systemSettingsStore.get("notifications.pushEnabled")) return false;

		const rows = await notificationDeliveriesRepository.listDue({ now, channels: ["push"], limit: DRAIN_BATCH_SIZE });
		if (rows.length === 0) return false;

		const devices = await pushDevicesRepository.findByIds(rows.map((row) => row.target));
		const deviceById = new Map(devices.map((device) => [device.id, device]));
		const notifications = await this.notificationsById(rows.map((row) => row.notificationId));

		const deliverable: NotificationDeliveryRow[] = [];
		const attempts: Array<{ event: NotificationEvent; device: PushDeliveryTarget }> = [];
		const goneIds: string[] = [];
		for (const row of rows) {
			const device = deviceById.get(row.target);
			const notification = notifications.get(row.notificationId);
			if (!(device && notification)) {
				goneIds.push(row.id);
				continue;
			}
			deliverable.push(row);
			attempts.push({ event: eventFromNotificationRow(notification), device });
		}
		if (goneIds.length > 0) await notificationDeliveriesRepository.complete(goneIds, now, DEVICE_NOT_REGISTERED_CODE);
		if (attempts.length === 0) return true;

		const outcomes = await sendPushMessages(attempts);
		const successes: Array<{ row: NotificationDeliveryRow; type: string; lastErrorCode: string | null }> = [];
		for (let index = 0; index < outcomes.length; index++) {
			const row = deliverable[index];
			const outcome = outcomes[index];
			if (!(row && outcome)) continue;
			if (outcome.transportError !== undefined) {
				logger.warn("Push delivery failed", { error: sanitizeLogValue(outcome.transportError), type: outcome.event.type });
				await notificationDeliveriesRepository.scheduleRetry(row.id, retryPlan(row, outcome.transportError, now, PUSH_REQUEST_FAILED_CODE));
				continue;
			}
			if (outcome.databaseError !== undefined) {
				logger.warn("Push delivery failed", { error: sanitizeLogValue(outcome.databaseError), type: outcome.event.type });
				await notificationDeliveriesRepository.scheduleRetry(row.id, retryPlan(row, outcome.databaseError, now, PUSH_DELIVERY_FAILED_CODE));
				continue;
			}
			successes.push({ row, type: outcome.event.type, lastErrorCode: outcome.ticketError ?? null });
		}

		await this.completePushSuccesses(successes, now);

		return true;
	}

	/**
	 * Completes accepted push rows in one grouped terminal update per error code. Every row whose terminal
	 * update still fails after the per-row fallback is logged and rescheduled like any other push failure;
	 * the first failure is then thrown so the drain loop records the batch failure as before.
	 */
	private async completePushSuccesses(
		successes: ReadonlyArray<{ row: NotificationDeliveryRow; type: string; lastErrorCode: string | null }>,
		now: Date,
	): Promise<void> {
		const failures = await notificationDeliveriesRepository.completeGrouped(
			successes.map((success) => ({ id: success.row.id, lastErrorCode: success.lastErrorCode })),
			now,
		);
		if (failures.length === 0) return;

		const successById = new Map(successes.map((success) => [success.row.id, success]));
		for (const failure of failures) {
			const success = successById.get(failure.id);
			if (!success) continue;
			logger.warn("Push delivery failed", { error: sanitizeLogValue(failure.error), type: success.type });
			await notificationDeliveriesRepository.scheduleRetry(
				success.row.id,
				retryPlan(success.row, failure.error, now, PUSH_DELIVERY_FAILED_CODE),
			);
		}
		const firstFailure = failures[0];
		if (firstFailure) throw firstFailure.error;
	}
}
