import { systemSettingsStore } from "@/config/system-settings.store";
import {
	EXPO_PUSH_MAX_MESSAGES,
	type ExpoPushMessage,
	type ExpoPushTicket,
	expoPushTransport,
} from "@/integrations/expo-push/expo-push.adapter";
import { type PushDeliveryTarget, pushDevicesRepository } from "@/repositories/notifications/push-devices.repository";
import type { NotificationEvent } from "@/services/notifications/core/notification-event.utils";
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

/** One message to send, with the device it goes to. */
export interface PushMessageAttempt {
	event: PushNotificationEvent;
	device: PushDeliveryTarget;
}

/**
 * What one send attempt produced. Exactly one verdict applies: the request was never answered
 * (`transportError`, retryable) or its tickets could not be applied (`databaseError`, retryable), or Expo
 * answered — `ticketError` then names its rejection reason and the delivery is finished, because resending
 * the same message to the same device would earn the same answer.
 */
export interface PushAttemptOutcome {
	event: PushNotificationEvent;
	device: PushDeliveryTarget;
	transportError?: unknown;
	databaseError?: unknown;
	ticketError?: string | undefined;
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
 * Sends every message in batches of at most `EXPO_PUSH_MAX_MESSAGES`, in order, and returns one outcome per
 * message in the same order. A failed request leaves every device registered, because a failed request says
 * nothing about a device; only Expo's per-message tickets change device rows.
 */
export async function sendPushMessages(messages: readonly PushMessageAttempt[]): Promise<PushAttemptOutcome[]> {
	const outcomes: PushAttemptOutcome[] = [];
	for (let offset = 0; offset < messages.length; offset += EXPO_PUSH_MAX_MESSAGES) {
		outcomes.push(...(await sendChunk(messages.slice(offset, offset + EXPO_PUSH_MAX_MESSAGES))));
	}

	return outcomes;
}

/** The end of the consecutive run of one event starting at `start`. */
function runEndIndex(messages: readonly PushMessageAttempt[], start: number): number {
	const event = messages[start]?.event;
	let end = start + 1;
	while (end < messages.length && messages[end]?.event === event) end++;

	return end;
}

/** Warns once per event run in a rejected batch, with that run's message count. */
function warnBatchFailure(messages: readonly PushMessageAttempt[], error: unknown): void {
	const sanitized = sanitizeLogValue(error);
	for (let index = 0; index < messages.length; ) {
		const runEnd = runEndIndex(messages, index);
		const message = messages[index];
		if (message) logger.warn("Push batch was not accepted by Expo", { error: sanitized, count: runEnd - index, type: message.event.type });
		index = runEnd;
	}
}

/**
 * Sends one batch of at most `EXPO_PUSH_MAX_MESSAGES` and applies its tickets positionally. A rejected request
 * warns once per event run inside the batch and reports every message as a transport failure; a database
 * failure while applying one event's tickets is reported for that run only, later runs still apply.
 */
async function sendChunk(messages: readonly PushMessageAttempt[]): Promise<PushAttemptOutcome[]> {
	let tickets: ExpoPushTicket[];
	try {
		tickets = await expoPushTransport.send(
			messages.map((message) => buildMessage(message.event, message.device.token)),
			AbortSignal.timeout(PUSH_REQUEST_TIMEOUT_MS),
		);
	} catch (error) {
		warnBatchFailure(messages, error);

		return messages.map((message) => ({ event: message.event, device: message.device, transportError: error }));
	}

	const outcomes: PushAttemptOutcome[] = [];
	for (let index = 0; index < messages.length; ) {
		const runEnd = runEndIndex(messages, index);
		const applied = await applyRunTickets(messages, index, runEnd, tickets);
		for (let runIndex = index; runIndex < runEnd; runIndex++) {
			const message = messages[runIndex];
			if (!message) continue;
			const ticketError = applied.ticketErrors[runIndex - index];
			if (applied.databaseError !== undefined) {
				outcomes.push({ event: message.event, device: message.device, databaseError: applied.databaseError });
				continue;
			}
			if (ticketError === undefined) {
				outcomes.push({ event: message.event, device: message.device });
				continue;
			}
			outcomes.push({ event: message.event, device: message.device, ticketError });
		}
		index = runEnd;
	}

	return outcomes;
}

interface AppliedRun {
	ticketErrors: Array<string | undefined>;
	databaseError?: unknown;
}

/**
 * Applies the tickets of one event run. Only token-level answers from Expo change a device row:
 * unregistered devices are removed and credential failures counted, each in one statement for the
 * whole run; accepted devices are cleared in one statement after the run, so a device also counted
 * in the run ends cleared exactly as when its error ticket was applied first.
 */
async function applyRunTickets(
	messages: readonly PushMessageAttempt[],
	start: number,
	end: number,
	tickets: readonly ExpoPushTicket[],
): Promise<AppliedRun> {
	const ticketErrors: Array<string | undefined> = [];
	try {
		const okIds: string[] = [];
		const notRegisteredIds: string[] = [];
		const invalidCounts = new Map<string, number>();
		for (let index = start; index < end; index++) {
			const message = messages[index];
			const ticket = tickets[index];
			if (!(message && ticket)) {
				ticketErrors.push(undefined);
				continue;
			}
			if (ticket.status === "ok") {
				ticketErrors.push(undefined);
				okIds.push(message.device.id);
				continue;
			}
			const reason = ticket.details?.error ?? "unknown";
			ticketErrors.push(reason);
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
		return { ticketErrors, databaseError: error };
	}

	return { ticketErrors };
}
