import { describe, expect, test } from "bun:test";

import { useTimeZone } from "../../../../tests/helpers/time-zone.helper";
import {
	createDeliveryDecisionTemplate,
	decideDeliveryAction,
	decideDeliveryActionFromTemplate,
	isWithinQuietHours,
	type NotificationDeliverySettings,
} from "./notification-delivery.policy";

useTimeZone("Europe/Warsaw");

const UNSET: NotificationDeliverySettings = {
	digestWindowMinutes: 0,
	quietHoursStart: "",
	quietHoursEnd: "",
	disabledCategories: [],
	channelLimitPerHour: 0,
};

function decision(type: string, settings: NotificationDeliverySettings, at: Date, mutedTypes: readonly string[] = []) {
	return decideDeliveryAction({ type, settings, mutedTypes, now: at });
}

describe("notification delivery defaults", () => {
	test("delivers immediately when no control is configured", () => {
		expect(decision("new_episode", UNSET, new Date(2026, 0, 1, 12, 0))).toEqual({ action: "deliver", delayMs: 0 });
		expect(decision("worker_failed", UNSET, new Date(2026, 0, 1, 2, 0))).toEqual({ action: "deliver", delayMs: 0 });
	});
});

describe("notification category opt-out", () => {
	test("drops only the opted-out category", () => {
		const settings: NotificationDeliverySettings = { ...UNSET, disabledCategories: ["library", "security"] };

		expect(decision("new_episode", settings, new Date(2026, 0, 1, 12, 0))).toEqual({ action: "drop", delayMs: 0 });
		expect(decision("update_available", settings, new Date(2026, 0, 1, 12, 0))).toEqual({ action: "deliver", delayMs: 0 });
		expect(decision("worker_failed", settings, new Date(2026, 0, 1, 12, 0))).toEqual({ action: "deliver", delayMs: 0 });
	});

	test("a profile muting a category leaves other categories alone", () => {
		const at = new Date(2026, 0, 1, 12, 0);

		expect(decision("new_episode", UNSET, at, ["playback"])).toEqual({ action: "deliver", delayMs: 0 });
		expect(decision("playback_error", UNSET, at, ["playback"])).toEqual({ action: "drop", delayMs: 0 });
	});

	test("critical and security types bypass opt-out and quiet hours", () => {
		const settings: NotificationDeliverySettings = {
			...UNSET,
			disabledCategories: ["library", "system", "security", "plugins", "playback"],
			quietHoursStart: "00:00",
			quietHoursEnd: "23:59",
		};
		const at = new Date(2026, 0, 1, 12, 0);

		expect(decision("worker_failed", settings, at)).toEqual({ action: "deliver", delayMs: 0 });
		expect(decision("security_alert", settings, at)).toEqual({ action: "deliver", delayMs: 0 });
		expect(decision("backup_stale", settings, at)).toEqual({ action: "deliver", delayMs: 0 });
	});
});

describe("quiet hours", () => {
	test("start is inclusive and end is exclusive without a midnight wrap", () => {
		const start = "01:00";
		const end = "03:00";

		expect(isWithinQuietHours(new Date(2026, 0, 1, 0, 59), start, end)).toBe(false);
		expect(isWithinQuietHours(new Date(2026, 0, 1, 1, 0), start, end)).toBe(true);
		expect(isWithinQuietHours(new Date(2026, 0, 1, 2, 59), start, end)).toBe(true);
		expect(isWithinQuietHours(new Date(2026, 0, 1, 3, 0), start, end)).toBe(false);
	});

	test("wraps over midnight", () => {
		const start = "22:00";
		const end = "06:00";

		expect(isWithinQuietHours(new Date(2026, 0, 1, 21, 59), start, end)).toBe(false);
		expect(isWithinQuietHours(new Date(2026, 0, 1, 22, 0), start, end)).toBe(true);
		expect(isWithinQuietHours(new Date(2026, 0, 2, 2, 0), start, end)).toBe(true);
		expect(isWithinQuietHours(new Date(2026, 0, 2, 6, 0), start, end)).toBe(false);
	});

	test("queues non-critical deliveries until the end of quiet hours", () => {
		const settings: NotificationDeliverySettings = { ...UNSET, quietHoursStart: "22:00", quietHoursEnd: "06:00" };

		expect(decision("new_episode", settings, new Date(2026, 0, 1, 21, 59))).toEqual({ action: "deliver", delayMs: 0 });
		expect(decision("new_episode", settings, new Date(2026, 0, 1, 22, 0))).toEqual({ action: "queue", delayMs: 28_800_000 });
		expect(decision("new_episode", settings, new Date(2026, 0, 2, 2, 0))).toEqual({ action: "queue", delayMs: 14_400_000 });
		expect(decision("new_episode", settings, new Date(2026, 0, 2, 6, 0))).toEqual({ action: "deliver", delayMs: 0 });
	});

	test("uses the quiet-hours end as the digest deadline when both are enabled", () => {
		const settings: NotificationDeliverySettings = {
			...UNSET,
			digestWindowMinutes: 15,
			quietHoursStart: "22:00",
			quietHoursEnd: "06:00",
		};

		expect(decision("new_episode", settings, new Date(2026, 0, 1, 23, 30))).toEqual({ action: "digest", delayMs: 23_400_000 });
		expect(decision("new_episode", settings, new Date(2026, 0, 2, 12, 0))).toEqual({ action: "digest", delayMs: 900_000 });
	});
});

describe("notification delivery template for a fan-out", () => {
	test("a muted category drops only its recipients from a quiet-hours template", () => {
		const settings: NotificationDeliverySettings = { ...UNSET, quietHoursStart: "22:00", quietHoursEnd: "06:00" };
		const template = createDeliveryDecisionTemplate({ type: "new_episode", settings, now: new Date(2026, 0, 1, 23, 30) });

		expect(decideDeliveryActionFromTemplate(template, [])).toEqual({ action: "queue", delayMs: 23_400_000 });
		expect(decideDeliveryActionFromTemplate(template, ["library"])).toEqual({ action: "drop", delayMs: 0 });
		expect(decideDeliveryActionFromTemplate(template, ["new_episode"])).toEqual({ action: "queue", delayMs: 23_400_000 });
		expect(decideDeliveryActionFromTemplate(template, ["playback"])).toEqual({ action: "queue", delayMs: 23_400_000 });
	});

	test("critical types deliver from a template even when their category is muted and settings-disabled", () => {
		const settings: NotificationDeliverySettings = {
			...UNSET,
			disabledCategories: ["library", "system", "security", "plugins", "playback"],
			quietHoursStart: "00:00",
			quietHoursEnd: "23:59",
			digestWindowMinutes: 15,
		};
		const template = createDeliveryDecisionTemplate({ type: "worker_failed", settings, now: new Date(2026, 0, 1, 12, 0) });

		expect(decideDeliveryActionFromTemplate(template, [])).toEqual({ action: "deliver", delayMs: 0 });
		expect(decideDeliveryActionFromTemplate(template, ["system"])).toEqual({ action: "deliver", delayMs: 0 });
	});

	test("a settings-disabled category drops every recipient from the template", () => {
		const settings: NotificationDeliverySettings = {
			...UNSET,
			disabledCategories: ["library"],
			quietHoursStart: "22:00",
			quietHoursEnd: "06:00",
			digestWindowMinutes: 15,
		};
		const template = createDeliveryDecisionTemplate({ type: "new_episode", settings, now: new Date(2026, 0, 1, 23, 30) });

		expect(decideDeliveryActionFromTemplate(template, [])).toEqual({ action: "drop", delayMs: 0 });
		expect(decideDeliveryActionFromTemplate(template, ["playback"])).toEqual({ action: "drop", delayMs: 0 });
	});

	test("a digest template waits the digest window by day and the quiet-hours end at night", () => {
		const settings: NotificationDeliverySettings = {
			...UNSET,
			digestWindowMinutes: 15,
			quietHoursStart: "22:00",
			quietHoursEnd: "06:00",
		};
		const day = createDeliveryDecisionTemplate({ type: "new_episode", settings, now: new Date(2026, 0, 2, 12, 0) });
		const night = createDeliveryDecisionTemplate({ type: "new_episode", settings, now: new Date(2026, 0, 1, 23, 30) });

		expect(decideDeliveryActionFromTemplate(day, [])).toEqual({ action: "digest", delayMs: 900_000 });
		expect(decideDeliveryActionFromTemplate(day, ["library"])).toEqual({ action: "drop", delayMs: 0 });
		expect(decideDeliveryActionFromTemplate(night, [])).toEqual({ action: "digest", delayMs: 23_400_000 });
	});

	test("a day template delivers immediately for unmuted recipients", () => {
		const template = createDeliveryDecisionTemplate({ type: "new_episode", settings: UNSET, now: new Date(2026, 0, 1, 12, 0) });

		expect(decideDeliveryActionFromTemplate(template, [])).toEqual({ action: "deliver", delayMs: 0 });
		expect(decideDeliveryActionFromTemplate(template, ["playback"])).toEqual({ action: "deliver", delayMs: 0 });
		expect(decideDeliveryActionFromTemplate(template, ["library"])).toEqual({ action: "drop", delayMs: 0 });
	});
});
