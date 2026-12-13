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

function buildMessage(event: PushNotificationEvent, token: string): ExpoPushMessage {
	return {
		to: token,
		title: PUSH_TITLE,
		body: PUSH_BODY,
		data: { notificationId: event.id, type: event.type, link: event.link },
		sound: "default",
	};
}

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
): Promise<Array<readonly PushDeliveryTarget[]> | undefined> {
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

		return scoped.map((row) => ({ id: row.id, token: row.token }));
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
	for (let offset = 0; offset < targets.length; offset += EXPO_PUSH_MAX_MESSAGES) {
		await sendBatch(event, targets.slice(offset, offset + EXPO_PUSH_MAX_MESSAGES));
	}
}

async function sendBatch(event: PushNotificationEvent, batch: readonly PushDeliveryTarget[]): Promise<void> {
	let tickets: ExpoPushTicket[];
	try {
		tickets = await expoPushTransport.send(
			batch.map((device) => buildMessage(event, device.token)),
			AbortSignal.timeout(PUSH_REQUEST_TIMEOUT_MS),
		);
	} catch (error) {
		logger.warn("Push batch was not accepted by Expo", { error: sanitizeLogValue(error), count: batch.length, type: event.type });

		return;
	}

	const okIds: string[] = [];
	for (const [index, device] of batch.entries()) {
		const ticket = tickets[index];
		if (!ticket) continue;
		if (ticket.status === "ok") {
			okIds.push(device.id);
			continue;
		}
		await applyErrorTicket(device.id, ticket, event.type);
	}
	if (okIds.length > 0) await pushDevicesRepository.clearFailures(okIds);
}

/** Updates the device from one error ticket. Only token-level answers from Expo change the device row. */
async function applyErrorTicket(deviceId: string, ticket: Extract<ExpoPushTicket, { status: "error" }>, type: string): Promise<void> {
	const reason = ticket.details?.error ?? "unknown";
	logger.warn("Expo rejected a push message", { reason, type });
	if (reason === "DeviceNotRegistered") {
		await pushDevicesRepository.deleteById(deviceId);

		return;
	}

	if (reason === "InvalidCredentials") {
		const failures = await pushDevicesRepository.recordFailure(deviceId, new Date());
		if (failures !== undefined && failures >= PUSH_MAX_FAILURES) await pushDevicesRepository.deleteById(deviceId);
	}
}

/**
 * Best-effort delivery, started after a notification is stored and the delivery policy has let it through. Errors are
 * logged and never raised, so a push failure cannot fail the action that created the notification.
 */
export function dispatchPushCatching(event: PushNotificationEvent, preloadedTargets?: readonly PushDeliveryTarget[]): void {
	detachCatching(deliverPushNotification(event, preloadedTargets), (error) => {
		logger.warn("Push delivery failed", { error: sanitizeLogValue(error), type: event.type });
	});
}
