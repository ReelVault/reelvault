import type { OutgoingNotification, PluginNotificationChannel } from "@reelvault/sdk/plugin";

import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import {
	CHANNEL_DIGEST_CODE,
	CHANNEL_RATE_LIMITED_CODE,
	notificationChannelLimiter,
} from "@/services/notifications/delivery/notification-channel.limiter";
import { categoryForNotification, isCriticalNotification } from "@/services/notifications/preferences/notification-categories.policy";
import { withTimeoutIfThenable } from "@/utils/async/promise.utils";
import { DomainError, errorMessage } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

const logger = createLogger("NotificationChannels");

interface RegisteredChannel {
	pluginId: string;
	channel: PluginNotificationChannel;
}

const channels = new Map<string, RegisteredChannel>();

/** Bumped on every register/unregister; the dispatch snapshot below is rebuilt only when it changes. */
let channelsGeneration = 0;
let snapshotGeneration = -1;
let channelSnapshot: Array<[string, RegisteredChannel]> | null = null;

export interface NotificationChannelFailure {
	pluginId: string;
	channelId: string;
	message: string;
}

type NotificationChannelFailureListener = (failure: NotificationChannelFailure) => void;

const failureListeners = new Set<NotificationChannelFailureListener>();
/** Channels whose last delivery failed. A failure is reported once per failing streak, so a channel that keeps failing stays quiet. */
const failingChannels = new Set<string>();

/** Hears about a channel that starts failing. Returns a function that stops listening. */
export function onNotificationChannelFailure(listener: NotificationChannelFailureListener): () => void {
	failureListeners.add(listener);

	return () => failureListeners.delete(listener);
}

/** Returns an unregister function — scopes push it onto their unsubscribe stack. */
export function registerNotificationChannel(pluginId: string, channel: PluginNotificationChannel): () => void {
	const key = `${pluginId}:${channel.id}`;
	if (channels.has(key)) {
		throw new DomainError("conflict", `Notification channel '${channel.id}' is already registered`, {
			code: "plugin.notification_channel.duplicate",
			params: { pluginId, channelId: channel.id },
		});
	}

	channels.set(key, { pluginId, channel });
	channelsGeneration++;

	return () => {
		channels.delete(key);
		failingChannels.delete(key);
		channelsGeneration++;
	};
}

/** Whether any external channel is registered; callers can skip building a dispatch for nobody. */
export function hasNotificationChannels(): boolean {
	return channels.size > 0;
}

function reportChannelFailure(key: string, entry: { pluginId: string; channel: PluginNotificationChannel }, error: unknown): void {
	if (failingChannels.has(key)) return;

	failingChannels.add(key);
	const failure: NotificationChannelFailure = {
		pluginId: entry.pluginId,
		channelId: entry.channel.id,
		message: errorMessage(error),
	};
	for (const listener of failureListeners) listener(failure);
}

/**
 * Best-effort fan-out to every registered external channel. One failing channel
 * never blocks or fails the notification itself — delivery is detached by the
 * caller and every channel error is contained here with attribution.
 */
export async function dispatchNotificationToChannels(notification: OutgoingNotification): Promise<void> {
	if (channels.size === 0) return;

	const now = new Date();

	// Reuse the entry snapshot until a register/unregister bumps the generation. Invalidation
	// only drops the reference (a rebuild allocates a new array), so a dispatch already mapping
	// over the old snapshot is unaffected by mid-dispatch register/unregister calls.
	if (channelSnapshot === null || snapshotGeneration !== channelsGeneration) {
		channelSnapshot = [...channels];
		snapshotGeneration = channelsGeneration;
	}
	const snapshot = channelSnapshot;

	// Channels deliver in parallel, each under its own time limit: a slow endpoint neither
	// holds up the channels after it nor keeps the dispatch open. The setting read and the
	// limiter decision are inside the per-channel try, so a failure there is contained and
	// reported per channel like a delivery failure.
	await Promise.all(
		snapshot.map(async ([key, entry]) => {
			try {
				const critical = isCriticalNotification(notification.type, categoryForNotification(notification.type));
				const limitPerHour = critical ? 0 : systemSettingsStore.get("notifications.channelLimitPerHour");
				const budget = notificationChannelLimiter.decide(key, notification.title, limitPerHour, now);
				if (!budget.allowed) {
					logger.info("Notification channel delivery dropped by its hourly limit", {
						channelKey: key,
						code: CHANNEL_RATE_LIMITED_CODE,
					});

					return;
				}

				if (budget.digest) {
					const digest: OutgoingNotification = {
						...notification,
						id: `${notification.id}:digest`,
						type: "notification_digest",
						title: "notification.digest",
						data: { code: CHANNEL_DIGEST_CODE, count: budget.digest.count, sample: budget.digest.sample },
					};
					await withTimeoutIfThenable(
						entry.channel.deliver(structuredClone(digest)),
						serverConfig.plugins.notifications.channelDeliveryTimeoutMs,
						`Notification channel ${key}`,
					);
				}
				await withTimeoutIfThenable(
					entry.channel.deliver(structuredClone(notification)),
					serverConfig.plugins.notifications.channelDeliveryTimeoutMs,
					`Notification channel ${key}`,
				);
				failingChannels.delete(key);
			} catch (error) {
				logger.warn("Notification channel delivery failed", { channelKey: key, pluginId: entry.pluginId, error });
				reportChannelFailure(key, entry, error);
			}
		}),
	);
}
