import { systemSettingsStore } from "@/config/system-settings.store";
import {
	EXPO_PUSH_MAX_MESSAGES,
	type ExpoPushMessage,
	type ExpoPushTicket,
	expoPushTransport,
} from "@/integrations/expo-push/expo-push.adapter";
import { type PushDeliveryTarget, pushDevicesRepository } from "@/repositories/notifications/push-devices.repository";
import type { NotificationEvent } from "@/services/notifications/core/notifications.service";
import { detachCatching } from "@/utils/async/promise.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { sanitizeLogValue } from "@/utils/logging/sanitize.utils";

const logger = createLogger("PushDelivery");

/** How long one Expo send request may take before its batch is abandoned. */
export const PUSH_REQUEST_TIMEOUT_MS = 10_000;

/** `InvalidCredentials` failures a device may accumulate before it is removed. */
export const PUSH_MAX_FAILURES = 5;

/**
 * The text shown on the lock screen. The server holds no translations (the clients translate each notification by
 * its type), so the push carries this generic line and no title, message or profile name. The app shows the full
 * notification once it is opened.
 */
const PUSH_TITLE = "ReelVault";
const PUSH_BODY = "You have a new notification.";

export type PushNotificationEvent = Pick<NotificationEvent, "id" | "userId" | "profileId" | "type" | "link">;

/** One queued message with the event it belongs to, so tickets map back to their device positionally. */
interface QueuedPushMessage {
	event: PushNotificationEvent;
	device: PushDeliveryTarget;
}

/**
 * Push messages collected across one fan-out dispatch and sent afterwards in batches of at most
 * `EXPO_PUSH_MAX_MESSAGES`. An entry without targets resolves its devices at flush time, exactly as
 * the per-event lookup did when no targets were preloaded.
 */
export interface PushDeliveryBatch {
	entries: Array<{ event: PushNotificationEvent; targets?: readonly PushDeliveryTarget[] | undefined }>;
}

export function createPushDeliveryBatch(): PushDeliveryBatch {
	return { entries: [] };
}

/** Queues one event's devices for the next batch flush. A known-empty target list queues nothing. */
export function queuePushDelivery(batch: PushDeliveryBatch, event: PushNotificationEvent, targets?: readonly PushDeliveryTarget[]): void {
	if (targets?.length === 0) return;
	batch.entries.push({ event, targets });
}

function buildMessage(event: PushNotificationEvent, token: string): ExpoPushMessage {
	return {
		to: token,
		title: PUSH_TITLE,
		body: PUSH_BODY,
		data: { notificationId: event.id, type: event.type, link: event.link },
		sound: "default",
	};
}

/** A preloaded delivery row as loaded for the fan-out: downstream reads only `id` and `token`; the extra fields stay internal and are never serialized or logged. */
type PreloadedPushDeliveryTarget = Awaited<ReturnType<typeof pushDevicesRepository.listDeliveryTargetsForUsers>>[number];

/**
 * Loads the devices of every recipient of one fan-out in a single batched query, aligned with the recipient list:
 * a profile-scoped recipient gets only that profile's devices, an account recipient every device of the account,
 * exactly as the per-event lookup resolves them. Returns `undefined` while push is disabled, so the caller falls
 * back to the per-event path, which then sends nothing. This is a snapshot taken at fan-out dispatch: a device
 * registered or deleted afterwards does not change this fan-out's targets. A failed batch read also falls back
 * to the per-event path, whose failures stay caught per recipient, so a push lookup cannot fail the fan-out.
 */
export async function preloadPushDeliveryTargets(
	recipients: ReadonlyArray<{ userId: string; profileId?: string | undefined }>,
): Promise<Array<readonly PreloadedPushDeliveryTarget[]> | undefined> {
	if (!systemSettingsStore.get("notifications.pushEnabled")) return undefined;
	if (recipients.length === 0) return [];

	let rows: Awaited<ReturnType<typeof pushDevicesRepository.listDeliveryTargetsForUsers>>;
	try {
		rows = await pushDevicesRepository.listDeliveryTargetsForUsers([...new Set(recipients.map((recipient) => recipient.userId))]);
	} catch (error) {
		logger.warn("Push devices could not be loaded for a fan-out", { error: sanitizeLogValue(error) });

		return undefined;
	}
	const byUserId = new Map<string, typeof rows>();
	for (const row of rows) {
		const owned = byUserId.get(row.userId);
		if (owned) owned.push(row);
		else byUserId.set(row.userId, [row]);
	}

	return recipients.map((recipient) => {
		const owned = byUserId.get(recipient.userId) ?? [];
		const scoped = recipient.profileId ? owned.filter((row) => row.profileId === recipient.profileId) : owned;

		return scoped;
	});
}

/**
 * Sends one notification to the devices it reaches. Does nothing while the administrator has push disabled; a
 * failed request is logged and leaves every device registered, because a failed request says nothing about a device.
 * `preloadedTargets`, when given, replaces the per-event lookup (see `preloadPushDeliveryTargets`).
 */
export async function deliverPushNotification(
	event: PushNotificationEvent,
	preloadedTargets?: readonly PushDeliveryTarget[],
): Promise<void> {
	if (!systemSettingsStore.get("notifications.pushEnabled")) return;

	const targets =
		preloadedTargets ?? (await pushDevicesRepository.listDeliveryTargets({ userId: event.userId, profileId: event.profileId }));
	const messages = targets.map((device) => ({ event, device }));
	for (let offset = 0; offset < messages.length; offset += EXPO_PUSH_MAX_MESSAGES) {
		const failures = await sendChunk(messages.slice(offset, offset + EXPO_PUSH_MAX_MESSAGES));
		const failure = failures[0];
		if (failure) throw failure.error;
	}
}

/**
 * Sends every queued message in batches of at most `EXPO_PUSH_MAX_MESSAGES`, in queue order. A database
 * failure stops only its own event (its later messages are skipped, as the per-event path skipped its
 * remaining batches); the failure is logged once for that event and never thrown.
 */
export async function flushPushDeliveryBatch(batch: PushDeliveryBatch): Promise<void> {
	if (batch.entries.length === 0) return;
	if (!systemSettingsStore.get("notifications.pushEnabled")) return;

	const messages: QueuedPushMessage[] = [];
	for (const entry of batch.entries) {
		const targets = await resolveEntryTargets(entry);
		if (!targets) continue;
		for (const device of targets) messages.push({ event: entry.event, device });
	}

	const failedEvents = new Set<PushNotificationEvent>();
	for (let offset = 0; offset < messages.length; offset += EXPO_PUSH_MAX_MESSAGES) {
		const chunk = messages.slice(offset, offset + EXPO_PUSH_MAX_MESSAGES).filter((message) => !failedEvents.has(message.event));
		if (chunk.length === 0) continue;
		const failures = await sendChunk(chunk);
		for (const failure of failures) {
			failedEvents.add(failure.event);
			logger.warn("Push delivery failed", { error: sanitizeLogValue(failure.error), type: failure.event.type });
		}
	}
}

async function resolveEntryTargets(entry: PushDeliveryBatch["entries"][number]): Promise<readonly PushDeliveryTarget[] | undefined> {
	if (entry.targets !== undefined) return entry.targets;

	try {
		return await pushDevicesRepository.listDeliveryTargets({ userId: entry.event.userId, profileId: entry.event.profileId });
	} catch (error) {
		logger.warn("Push delivery failed", { error: sanitizeLogValue(error), type: entry.event.type });

		return undefined;
	}
}

interface ChunkFailure {
	event: PushNotificationEvent;
	error: unknown;
}

/**
 * Sends one batch of at most `EXPO_PUSH_MAX_MESSAGES` and applies its tickets positionally. A rejected
 * request warns once per event run inside the batch and fails no device. A database failure while
 * applying one event's tickets is returned for that event; later runs still apply.
 */
async function sendChunk(messages: readonly QueuedPushMessage[]): Promise<ChunkFailure[]> {
	let tickets: ExpoPushTicket[];
	try {
		tickets = await expoPushTransport.send(
			messages.map((message) => buildMessage(message.event, message.device.token)),
			AbortSignal.timeout(PUSH_REQUEST_TIMEOUT_MS),
		);
	} catch (error) {
		warnBatchFailure(messages, error);

		return [];
	}

	const failures: ChunkFailure[] = [];
	for (let index = 0; index < messages.length; ) {
		const runEnd = runEndIndex(messages, index);
		const failure = await applyRunTickets(messages, index, runEnd, tickets);
		if (failure) failures.push(failure);
		index = runEnd;
	}

	return failures;
}

/** The end of the consecutive run of one event starting at `start`. */
function runEndIndex(messages: readonly QueuedPushMessage[], start: number): number {
	const event = messages[start]?.event;
	let end = start + 1;
	while (end < messages.length && messages[end]?.event === event) end++;

	return end;
}

/** Warns once per event run in a rejected batch, with that run's message count, as the per-event path did. */
function warnBatchFailure(messages: readonly QueuedPushMessage[], error: unknown): void {
	const sanitized = sanitizeLogValue(error);
	for (let index = 0; index < messages.length; ) {
		const runEnd = runEndIndex(messages, index);
		const message = messages[index];
		if (message) logger.warn("Push batch was not accepted by Expo", { error: sanitized, count: runEnd - index, type: message.event.type });
		index = runEnd;
	}
}

/**
 * Applies the tickets of one event run. Only token-level answers from Expo change a device row:
 * unregistered devices are removed and credential failures counted, each in one statement for the
 * whole run; accepted devices are cleared in one statement after the run, so a device also counted
 * in the run ends cleared exactly as when its error ticket was applied first.
 */
async function applyRunTickets(
	messages: readonly QueuedPushMessage[],
	start: number,
	end: number,
	tickets: readonly ExpoPushTicket[],
): Promise<ChunkFailure | undefined> {
	const first = messages[start];
	if (!first) return undefined;

	const okIds: string[] = [];
	const notRegisteredIds: string[] = [];
	const invalidCounts = new Map<string, number>();
	try {
		for (let index = start; index < end; index++) {
			const message = messages[index];
			const ticket = tickets[index];
			if (!(message && ticket)) continue;
			if (ticket.status === "ok") {
				okIds.push(message.device.id);
				continue;
			}
			const reason = ticket.details?.error ?? "unknown";
			logger.warn("Expo rejected a push message", { reason, type: message.event.type });
			if (reason === "DeviceNotRegistered") notRegisteredIds.push(message.device.id);
			else if (reason === "InvalidCredentials") invalidCounts.set(message.device.id, (invalidCounts.get(message.device.id) ?? 0) + 1);
		}
		if (notRegisteredIds.length > 0) await pushDevicesRepository.deleteByIds(notRegisteredIds);
		if (invalidCounts.size > 0) {
			const updated = await pushDevicesRepository.recordFailures(invalidCounts, new Date());
			const exhausted = updated.filter((row) => row.failureCount >= PUSH_MAX_FAILURES).map((row) => row.id);
			if (exhausted.length > 0) await pushDevicesRepository.deleteByIds(exhausted);
		}
		if (okIds.length > 0) await pushDevicesRepository.clearFailures(okIds);
	} catch (error) {
		return { event: first.event, error };
	}

	return undefined;
}

/**
 * Best-effort delivery, started after a notification is stored and the delivery policy has let it through. Errors are
 * logged and never raised, so a push failure cannot fail the action that created the notification.
 */
export function dispatchPushCatching(event: PushNotificationEvent, preloadedTargets?: readonly PushDeliveryTarget[]): void {
	// Disabled push and a known-empty target list dispatch nothing, mirroring deliverPushNotification's
	// guards; enabled delivery below keeps its caught-error logging.
	if (!systemSettingsStore.get("notifications.pushEnabled")) return;
	if (preloadedTargets?.length === 0) return;

	detachCatching(deliverPushNotification(event, preloadedTargets), (error) => {
		logger.warn("Push delivery failed", { error: sanitizeLogValue(error), type: event.type });
	});
}

/** Best-effort flush of one collected fan-out batch, detached exactly as the per-event dispatch was. */
export function dispatchPushBatchCatching(batch: PushDeliveryBatch): void {
	detachCatching(flushPushDeliveryBatch(batch), (error) => {
		logger.warn("Push delivery failed", { error: sanitizeLogValue(error) });
	});
}
