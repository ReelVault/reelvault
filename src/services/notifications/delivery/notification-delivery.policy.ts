import { MINUTE } from "@/config/server/server.constants";
import { systemSettingsStore } from "@/config/system-settings.store";
import {
	categoryForNotification,
	isCriticalNotification,
	isDigestNotification,
	type NotificationCategory,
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

/**
 * The fanout-constant part of a delivery decision: everything derived from the notification type, its source and
 * the delivery settings at one instant. Only the muted-category check varies per recipient.
 */
export interface DeliveryDecisionTemplate {
	category: NotificationCategory;
	critical: boolean;
	/** The category is disabled in the delivery settings, so every recipient drops. */
	settingsDisabled: boolean;
	/** The decision when the type is neither critical, settings-disabled nor muted for the recipient. */
	decision: DeliveryDecision;
}

export function createDeliveryDecisionTemplate(input: Omit<DeliveryDecisionInput, "mutedTypes">): DeliveryDecisionTemplate {
	const { type, settings, now } = input;
	const category = categoryForNotification(type, input.sourcePluginId);
	const critical = isCriticalNotification(type, category);
	const settingsDisabled = settings.disabledCategories.includes(category);
	if (critical || settingsDisabled) {
		return { category, critical, settingsDisabled, decision: { action: "deliver", delayMs: 0 } };
	}

	const quiet = isWithinQuietHours(now, settings.quietHoursStart, settings.quietHoursEnd);
	if (settings.digestWindowMinutes > 0 && !isDigestNotification(type)) {
		let delayMs = settings.digestWindowMinutes * MINUTE;
		if (quiet) delayMs = millisecondsUntilQuietHoursEnd(now, settings.quietHoursStart, settings.quietHoursEnd);

		return { category, critical, settingsDisabled, decision: { action: "digest", delayMs } };
	}

	if (quiet) {
		const decision: DeliveryDecision = {
			action: "queue",
			delayMs: millisecondsUntilQuietHoursEnd(now, settings.quietHoursStart, settings.quietHoursEnd),
		};
		return { category, critical, settingsDisabled, decision };
	}

	return { category, critical, settingsDisabled, decision: { action: "deliver", delayMs: 0 } };
}

export function decideDeliveryActionFromTemplate(template: DeliveryDecisionTemplate, mutedTypes: readonly string[]): DeliveryDecision {
	if (template.critical) return { action: "deliver", delayMs: 0 };
	if (template.settingsDisabled || mutedTypes.some((value) => value === template.category)) {
		return { action: "drop", delayMs: 0 };
	}

	return { action: template.decision.action, delayMs: template.decision.delayMs };
}

export function decideDeliveryAction(input: DeliveryDecisionInput): DeliveryDecision {
	return decideDeliveryActionFromTemplate(createDeliveryDecisionTemplate(input), input.mutedTypes);
}
