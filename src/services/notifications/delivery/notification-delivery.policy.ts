import { MINUTE } from "@/config/server/server.constants";
import { systemSettingsStore } from "@/config/system-settings.store";
import {
	categoryForNotification,
	isCriticalNotification,
	isDigestNotification,
} from "@/services/notifications/preferences/notification-categories.policy";

/** All controls are off until an administrator sets them; defaults preserve immediate delivery. */
export interface NotificationDeliverySettings {
	digestWindowMinutes: number;
	quietHoursStart: string;
	quietHoursEnd: string;
	disabledCategories: string[];
	channelLimitPerHour: number;
}

export function readNotificationDeliverySettings(): NotificationDeliverySettings {
	return {
		digestWindowMinutes: systemSettingsStore.get("notifications.digestWindowMinutes"),
		quietHoursStart: systemSettingsStore.get("notifications.quietHoursStart"),
		quietHoursEnd: systemSettingsStore.get("notifications.quietHoursEnd"),
		disabledCategories: systemSettingsStore.get("notifications.disabledCategories"),
		channelLimitPerHour: systemSettingsStore.get("notifications.channelLimitPerHour"),
	};
}

/** `HH:MM` in server local time, or null when quiet hours are unset. */
export function timeOfDayMinutes(value: string): number | null {
	if (!value) return null;

	const [hours, minutes] = value.split(":");
	if (hours === undefined || minutes === undefined) return null;

	return Number(hours) * 60 + Number(minutes);
}

/** Inclusive start, exclusive end; an end before the start wraps over midnight. */
export function isWithinQuietHours(now: Date, start: string, end: string): boolean {
	const startMinutes = timeOfDayMinutes(start);
	const endMinutes = timeOfDayMinutes(end);
	if (startMinutes === null || endMinutes === null || startMinutes === endMinutes) return false;

	const nowMinutes = now.getHours() * 60 + now.getMinutes();
	if (startMinutes < endMinutes) return nowMinutes >= startMinutes && nowMinutes < endMinutes;

	return nowMinutes >= startMinutes || nowMinutes < endMinutes;
}

/** Delay until the end of the current quiet-hours range, in milliseconds. */
export function millisecondsUntilQuietHoursEnd(now: Date, start: string, end: string): number {
	const endMinutes = timeOfDayMinutes(end);
	if (endMinutes === null || !isWithinQuietHours(now, start, end)) return 0;

	const nowMinutes = now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60;
	const minutesLeft = endMinutes - nowMinutes;

	return (minutesLeft > 0 ? minutesLeft : minutesLeft + 24 * 60) * MINUTE;
}

export type DeliveryAction = "deliver" | "drop" | "digest" | "queue";

export interface DeliveryDecision {
	action: DeliveryAction;
	/** How long delayed delivery waits; zero for immediate actions. */
	delayMs: number;
}

export interface DeliveryDecisionInput {
	type: string;
	sourcePluginId?: string | null | undefined;
	/** Profile's existing muted notification types; a category name mutes the whole category. */
	mutedTypes: readonly string[];
	settings: NotificationDeliverySettings;
	now: Date;
}

export function decideDeliveryAction(input: DeliveryDecisionInput): DeliveryDecision {
	const { type, settings, now } = input;
	const category = categoryForNotification(type, input.sourcePluginId);
	const immediate: DeliveryDecision = { action: "deliver", delayMs: 0 };

	if (isCriticalNotification(type, category)) return immediate;

	const disabled = (categories: readonly string[]): boolean => categories.some((value) => value === category);
	if (disabled(settings.disabledCategories) || disabled(input.mutedTypes)) return { action: "drop", delayMs: 0 };

	const quiet = isWithinQuietHours(now, settings.quietHoursStart, settings.quietHoursEnd);
	if (settings.digestWindowMinutes > 0 && !isDigestNotification(type)) {
		let delayMs = settings.digestWindowMinutes * MINUTE;
		if (quiet) delayMs = millisecondsUntilQuietHoursEnd(now, settings.quietHoursStart, settings.quietHoursEnd);

		return { action: "digest", delayMs };
	}

	if (quiet) {
		return { action: "queue", delayMs: millisecondsUntilQuietHoursEnd(now, settings.quietHoursStart, settings.quietHoursEnd) };
	}

	return immediate;
}
