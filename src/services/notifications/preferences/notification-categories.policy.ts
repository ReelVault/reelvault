import {
	isReservedPluginNotificationType,
	PLUGIN_RESERVED_NOTIFICATION_PREFIXES,
	PLUGIN_RESERVED_NOTIFICATION_TYPE_SET,
} from "@reelvault/sdk/common";

import { DomainError } from "@/utils/errors/domain.errors";

/**
 * Notification categories are derived from stable notification types, never from
 * free-form titles. An unknown core type falls into `system`; a plugin-authored
 * type falls into `plugins`. Both stay opt-out-able.
 */
export const NOTIFICATION_CATEGORIES = ["library", "playback", "system", "plugins", "security"] as const;

export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

const TYPE_CATEGORIES: Record<string, NotificationCategory> = {
	new_episode: "library",
	new_episode_digest: "library",
	download_completed: "library",
	library_added: "library",
	library_added_digest: "library",
	update_available: "system",
	update_failed: "system",
	worker_failed: "system",
	resource_alert: "system",
	backup_verification_failed: "system",
	backup_stale: "system",
	notification_channel_failed: "system",
	notification_digest: "system",
};

const DIGEST_TYPES = new Set(["new_episode_digest", "library_added_digest", "notification_digest"]);

const CATEGORY_SET = new Set<string>(NOTIFICATION_CATEGORIES);

export function isKnownNotificationCategory(value: string): value is NotificationCategory {
	return CATEGORY_SET.has(value);
}

export function categoryForNotification(type: string, sourcePluginId?: string | null): NotificationCategory {
	if (type.startsWith("playback")) return "playback";
	if (PLUGIN_RESERVED_NOTIFICATION_PREFIXES.some((prefix) => type.startsWith(prefix))) return "security";

	const known = TYPE_CATEGORIES[type];
	if (known) return known;

	return sourcePluginId ? "plugins" : "system";
}

export function isCriticalNotification(type: string, category: NotificationCategory): boolean {
	// Ops and security notices must reach an administrator whatever the user opted out of.
	return category === "security" || PLUGIN_RESERVED_NOTIFICATION_TYPE_SET.has(type);
}

/**
 * A plugin may notify about its own domain, but may not mint a security notice
 * or one of the server's critical types — doing so would bypass opt-out and
 * impersonate an administrator alert.
 */
export function assertPluginNotificationType(type: string, sourcePluginId: string | null | undefined): void {
	if (!sourcePluginId) return;
	if (isReservedPluginNotificationType(type)) {
		throw new DomainError("validation", "A plugin cannot emit a reserved notification type", {
			code: "plugin.notification_type_reserved",
			params: { type },
		});
	}
}

export function isDigestNotification(type: string): boolean {
	return DIGEST_TYPES.has(type) || type.endsWith("_digest");
}
