import { describe, expect, test } from "bun:test";

import {
	assertPluginNotificationType,
	categoryForNotification,
	isCriticalNotification,
	isDigestNotification,
	isKnownNotificationCategory,
} from "./notification-categories.policy";

describe("notification category classification", () => {
	test("maps stable library and system types to their categories", () => {
		expect(categoryForNotification("new_episode")).toBe("library");
		expect(categoryForNotification("library_added_digest")).toBe("library");
		expect(categoryForNotification("update_available")).toBe("system");
		expect(categoryForNotification("backup_stale")).toBe("system");
	});

	test("groups plugin-authored and playback types without inventing new type names", () => {
		expect(categoryForNotification("bug-report", "org.reelvault.bug-reports")).toBe("plugins");
		expect(categoryForNotification("playback_error")).toBe("playback");
		expect(categoryForNotification("bug-report")).toBe("system");
	});

	test("treats security-prefixed types as security and critical", () => {
		expect(categoryForNotification("security_alert")).toBe("security");

		expect(isCriticalNotification("security_alert", "security")).toBe(true);
		expect(isCriticalNotification("backup_verification_failed", "system")).toBe(true);
		expect(isCriticalNotification("new_episode", "library")).toBe(false);
	});

	test("refuses plugin-authored security and critical notification types", () => {
		expect(() => assertPluginNotificationType("security_alert", "org.example.plugin")).toThrow(
			expect.objectContaining({ code: "plugin.notification_type_reserved" }),
		);
		expect(() => assertPluginNotificationType("backup_stale", "org.example.plugin")).toThrow(
			expect.objectContaining({ code: "plugin.notification_type_reserved" }),
		);
	});

	test.each([
		"update_failed",
		"worker_failed",
		"resource_alert",
		"backup_verification_failed",
		"backup_stale",
		"notification_channel_failed",
		"security_alert",
		"auth_session_revoked",
	])("refuses a plugin-authored reserved notification type %s", (type) => {
		expect(() => assertPluginNotificationType(type, "org.example.plugin")).toThrow(
			expect.objectContaining({ category: "validation", params: { type }, code: "plugin.notification_type_reserved" }),
		);
	});

	test("treats auth-prefixed types as security and critical", () => {
		expect(categoryForNotification("auth_session_revoked")).toBe("security");
		expect(isCriticalNotification("auth_session_revoked", "security")).toBe(true);
	});

	test("recognizes only the five stable categories and digest types", () => {
		expect(isKnownNotificationCategory("playback")).toBe(true);
		expect(isKnownNotificationCategory("misc")).toBe(false);
		expect(isDigestNotification("new_episode_digest")).toBe(true);
		expect(isDigestNotification("new_episode")).toBe(false);
	});
});
