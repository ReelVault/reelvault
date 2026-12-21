import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { rejectPluginHook } from "@reelvault/sdk/plugin";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { useTestDatabase } from "../helpers/test-database.helper";

const { pluginHookBus } = await import("@/system/extensions/plugin.hooks");
const { notificationsService } = await import("@/services/notifications/core/notifications.service");

const db = useTestDatabase();
const unsubscribers: Array<() => void> = [];

beforeEach(async () => {
	const client = db.client();
	await client.insert(schema.users).values([
		{ id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true },
		{ id: "admin-1", name: "Admin One", email: "admin1@example.com", emailVerified: true, role: "admin" },
		{ id: "admin-2", name: "Admin Two", email: "admin2@example.com", emailVerified: true, role: "admin" },
	]);
	await client.insert(schema.profiles).values({ id: "profile-1", userId: "user-1", name: "Default" });
});

afterEach(() => {
	for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
});

async function storedTitles(userId: string, profileId?: string): Promise<string[]> {
	const page = await notificationsService.getPage({ limit: 100 }, userId, profileId);

	return page.data.map((notification) => notification.title);
}

describe("beforeNotificationCreate hook on create", () => {
	it("stores the title and message a hook rewrites", async () => {
		unsubscribers.push(
			pluginHookBus.register("notice-plugin", "beforeNotificationCreate", ({ candidate }) => ({
				...candidate,
				title: "Rewritten title",
				message: "Rewritten message",
			})),
		);

		const id = await notificationsService.create({
			userId: "user-1",
			profileId: "profile-1",
			type: "notice",
			title: "Original title",
			message: "Original message",
		});

		expect(typeof id).toBe("string");
		const page = await notificationsService.getPage({}, "user-1", "profile-1");
		expect(page.data).toMatchObject([{ title: "Rewritten title", message: "Rewritten message" }]);
	});

	it("mutes a notification a hook skips: no id is returned and nothing is stored", async () => {
		unsubscribers.push(
			pluginHookBus.register("notice-plugin", "beforeNotificationCreate", ({ candidate }) => ({ ...candidate, skip: true })),
		);

		const id = await notificationsService.create({ userId: "user-1", profileId: "profile-1", type: "notice", title: "Muted" });

		expect(id).toBeNull();
		expect(await storedTitles("user-1", "profile-1")).toEqual([]);
	});

	it("refuses a hook that moves the notification to another user", async () => {
		unsubscribers.push(
			pluginHookBus.register("notice-plugin", "beforeNotificationCreate", ({ candidate }) => ({ ...candidate, userId: "admin-1" })),
		);

		await expect(
			notificationsService.create({ userId: "user-1", profileId: "profile-1", type: "notice", title: "Hello" }),
		).rejects.toMatchObject({ category: "validation", code: "plugin.hook_candidate_invalid" });
		expect(await storedTitles("user-1", "profile-1")).toEqual([]);
	});

	it("refuses a hook that empties the title", async () => {
		unsubscribers.push(
			pluginHookBus.register("notice-plugin", "beforeNotificationCreate", ({ candidate }) => ({ ...candidate, title: "" })),
		);

		await expect(
			notificationsService.create({ userId: "user-1", profileId: "profile-1", type: "notice", title: "Hello" }),
		).rejects.toMatchObject({ category: "validation", code: "plugin.hook_candidate_invalid" });
		expect(await storedTitles("user-1", "profile-1")).toEqual([]);
	});

	it("surfaces a hook rejection to the caller and stores nothing", async () => {
		unsubscribers.push(
			pluginHookBus.register("notice-plugin", "beforeNotificationCreate", () => {
				rejectPluginHook("notifications paused");
			}),
		);

		await expect(
			notificationsService.create({ userId: "user-1", profileId: "profile-1", type: "notice", title: "Hello" }),
		).rejects.toMatchObject({ category: "forbidden", code: "plugin.hook_rejected" });
		expect(await storedTitles("user-1", "profile-1")).toEqual([]);
	});
});

describe("beforeNotificationCreate hook on administrator fan-out", () => {
	it("runs once per administrator and mutes only the one a hook skips", async () => {
		unsubscribers.push(
			pluginHookBus.register("notice-plugin", "beforeNotificationCreate", ({ candidate }) =>
				candidate.userId === "admin-2" ? { ...candidate, skip: true } : { ...candidate, title: "For admins" },
			),
		);

		const count = await notificationsService.createForAdministrators({ type: "update", title: "Update available" });

		expect(count).toBe(1);
		expect(await storedTitles("admin-1")).toEqual(["For admins"]);
		expect(await storedTitles("admin-2")).toEqual([]);
	});

	it("stores the other administrators' notifications when a hook rejects one", async () => {
		unsubscribers.push(
			pluginHookBus.register("notice-plugin", "beforeNotificationCreate", ({ candidate }) => {
				if (candidate.userId === "admin-2") rejectPluginHook("admin is blocked");

				return undefined;
			}),
		);

		await expect(notificationsService.createForAdministrators({ type: "update", title: "Update available" })).rejects.toMatchObject({
			code: "plugin.hook_rejected",
		});
		expect(await storedTitles("admin-1")).toEqual(["Update available"]);
		expect(await storedTitles("admin-2")).toEqual([]);
	});
});
