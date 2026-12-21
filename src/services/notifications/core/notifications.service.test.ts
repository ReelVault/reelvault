import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import type { OutgoingNotification, PluginEventPayload } from "@reelvault/sdk/plugin";

import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { type ExpoPushMessage, type ExpoPushTicket, expoPushTransport } from "@/integrations/expo-push/expo-push.adapter";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { registerNotificationChannel } from "@/plugins/runtime/notification-channel.registry";
import { notificationsRepository } from "@/repositories/notifications/notifications.repository";
import { pushDevicesRepository } from "@/repositories/notifications/push-devices.repository";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { notificationCoalescer } from "@/services/notifications/coalescer/notification-coalescer.service";
import { webhookTransport } from "@/services/notifications/delivery/notification-webhook.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { getCachedResponseBody, responseBodyEpoch, responseCacheKey, setCachedResponseBody } from "@/utils/cache/response-body.cache";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { pushDeviceSeed } from "../../../../tests/helpers/push-devices.fixture";
import {
	insertMetadata,
	insertNotifications,
	insertPlaylistItems,
	insertPlaylists,
	insertProfilePreferenceOverrides,
	insertProfiles,
	insertPushDevices,
	insertUsers,
	selectNotificationDeliveries,
	selectNotifications,
	selectPushDevices,
} from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { notificationsService, reportChannelFailureToAdministrators } from "./notifications.service";
import { unreadCountCache } from "./unread-count.cache";

const db = useTestDatabase();

/** Puts a title on the profile's system default list, making the profile a new-episode recipient. */
async function seedDefaultListItem(profileId: string, metadataId: string): Promise<void> {
	const playlistId = `list-${profileId}`;
	const when = new Date("2026-01-01T00:00:00Z");
	await insertPlaylists(db.client(), {
		id: playlistId,
		profileId,
		kind: "watchlist",
		name: null,
		description: null,
		autoRemoveWatched: true,
		createdAt: when,
		updatedAt: when,
	});
	await insertPlaylistItems(db.client(), { id: `${playlistId}-item`, playlistId, metadataId, position: 0, addedAt: when });
}
const stubs: MethodStub[] = [];

beforeEach(async () => {
	notificationCoalescer.clear();
	await insertUsers(db.client(), [
		{ id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true },
		{ id: "admin-1", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" },
		{ id: "admin-2", name: "Second admin", email: "second@example.com", emailVerified: true, role: "admin" },
	]);
	await insertProfiles(db.client(), { id: "profile-1", userId: "user-1", name: "Default" });
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	systemSettingsStore.clearRuntimeValues();
});

async function storedNotifications() {
	return await selectNotifications(db.client());
}

/** Counts the INSERTs and preference SELECTs a fan-out issues against SQLite. */
function trackFanoutSql(): { counts: { inserts: number; preferenceSelects: number }; restore: () => void } {
	const originalQuery = Database.prototype.query;
	const counts = { inserts: 0, preferenceSelects: 0 };
	const querySpy = spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
		if (sql.includes('insert into "notifications"')) counts.inserts++;
		if (sql.includes("profile_preferences_overrides")) counts.preferenceSelects++;

		return originalQuery.call(this, sql);
	} as typeof originalQuery);

	return { counts, restore: () => querySpy.mockRestore() };
}

/** Counts the COUNT(*) statements against notifications issued while the spy is installed. */
function trackNotificationCounts(): { count: () => number; reset: () => void; restore: () => void } {
	const originalQuery = Database.prototype.query;
	let counts = 0;
	const querySpy = spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
		const lowered = sql.toLowerCase();
		if (lowered.includes("count(*)") && lowered.includes('from "notifications"')) counts++;

		return originalQuery.call(this, sql);
	} as typeof originalQuery);

	return {
		count: () => counts,
		reset: () => {
			counts = 0;
		},
		restore: () => querySpy.mockRestore(),
	};
}

/** Two unread rows and one read row for profile-1, oldest first. */
async function seedCachedPageRows(): Promise<void> {
	await insertNotifications(db.client(), [
		{
			id: "cached-n1",
			userId: "user-1",
			profileId: "profile-1",
			type: "system",
			title: "One",
			data: {},
			createdAt: new Date("2026-01-01T00:01:00.000Z"),
		},
		{
			id: "cached-n2",
			userId: "user-1",
			profileId: "profile-1",
			type: "new_episode",
			title: "Two",
			data: {},
			createdAt: new Date("2026-01-01T00:02:00.000Z"),
		},
		{
			id: "cached-n3-read",
			userId: "user-1",
			profileId: "profile-1",
			type: "system",
			title: "Read",
			data: {},
			readAt: new Date("2026-01-01T00:04:00.000Z"),
			createdAt: new Date("2026-01-01T00:03:00.000Z"),
		},
	]);
}

const OK_PUSH_TICKET: ExpoPushTicket = { status: "ok", id: "ticket-1" };

/** Replaces the Expo transport, records every batch and answers ok unless `onSend` intervenes. */
function stubExpoPush(onSend?: (messages: readonly ExpoPushMessage[]) => Promise<void>): ExpoPushMessage[][] {
	const batches: ExpoPushMessage[][] = [];
	stubs.push(
		stubMethod(expoPushTransport, "send", async (messages: readonly ExpoPushMessage[]) => {
			batches.push(messages.map((message) => ({ ...message })));
			if (onSend) await onSend(messages);

			return messages.map(() => OK_PUSH_TICKET);
		}),
	);

	return batches;
}

/** Push delivery is detached, so waits until the recorded batches hold `expected` messages. */
async function waitForPushMessages(batches: ExpoPushMessage[][], expected: number): Promise<void> {
	for (let attempt = 0; attempt < 1000; attempt++) {
		if (batches.flat().length >= expected) return;
		await Bun.sleep(1);
	}
}

/** Groups the recorded tokens by the stored notification each message carries. */
async function tokensByRecipient(batches: ExpoPushMessage[][]): Promise<Record<string, string[]>> {
	const rows = await storedNotifications();
	const recipientById = new Map(rows.map((row) => [row.id, `${row.userId}|${row.profileId ?? ""}`]));
	const grouped: Record<string, string[]> = {};
	for (const batch of batches) {
		for (const message of batch) {
			const key = recipientById.get(String(message.data?.notificationId)) ?? "unknown";
			const tokens = grouped[key];
			if (tokens) tokens.push(message.to);
			else grouped[key] = [message.to];
		}
	}

	return grouped;
}

/** Counts the SELECTs against push_devices issued while the spy is installed. */
function trackPushDeviceSelects(): { selects: () => number; restore: () => void } {
	const originalQuery = Database.prototype.query;
	let selects = 0;
	const querySpy = spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
		if (sql.includes('from "push_devices"') && sql.trimStart().toLowerCase().startsWith("select")) selects++;

		return originalQuery.call(this, sql);
	} as typeof originalQuery);

	return { selects: () => selects, restore: () => querySpy.mockRestore() };
}

/** Runs one fan-out under the push-device SELECT counter and returns how many SELECTs it issued. */
async function countPushDeviceSelectsDuring(run: () => Promise<void>): Promise<number> {
	const sql = trackPushDeviceSelects();
	try {
		await run();
	} finally {
		sql.restore();
	}

	return sql.selects();
}

async function insertFiveAdmins(): Promise<string[]> {
	const ids = ["admin-1", "admin-2", "admin-3", "admin-4", "admin-5"];
	await insertUsers(
		db.client(),
		ids.slice(2).map((id) => ({ id, name: id, email: `${id}@example.com`, emailVerified: true, role: "admin" })),
	);

	return ids;
}

describe("notificationsService read-state flips", () => {
	test("markRead throws access_denied for a notification that is not the caller's", async () => {
		await insertNotifications(db.client(), { id: "n1", userId: "admin-1", type: "system", title: "Private", data: {} });

		await expect(notificationsService.markRead("n1", "user-1")).rejects.toMatchObject({ code: "notification.access_denied" });
	});
});

describe("notificationsService.create link contract", () => {
	test("refuses an absolute link instead of storing it", async () => {
		await expect(
			notificationsService.create({
				userId: "user-1",
				profileId: "profile-1",
				type: "system",
				title: "Off-site",
				data: {},
				link: "https://evil.example/details/1",
			}),
		).rejects.toMatchObject({ code: "validation.failed" });
		expect(await storedNotifications()).toEqual([]);
	});

	test("refuses a protocol-relative link a client would resolve off-site", async () => {
		await expect(
			notificationsService.create({
				userId: "user-1",
				profileId: "profile-1",
				type: "system",
				title: "Off-site",
				data: {},
				link: "//evil.example",
			}),
		).rejects.toMatchObject({ code: "validation.failed" });
	});

	test("stores a root-relative in-app link", async () => {
		await notificationsService.create({
			userId: "user-1",
			profileId: "profile-1",
			type: "system",
			title: "Details",
			data: {},
			link: "/details/1",
		});

		expect(await storedNotifications()).toMatchObject([{ userId: "user-1", link: "/details/1" }]);
	});

	test("refuses an off-site link on the user fan-out path", async () => {
		await expect(
			notificationsService.createForUsers(["user-1"], {
				type: "system",
				title: "Off-site",
				data: {},
				link: "https://evil.example/details/1",
			}),
		).rejects.toMatchObject({ code: "validation.failed" });
		expect(await storedNotifications()).toEqual([]);
	});

	test("refuses an off-site link when a plugin notifies every administrator", async () => {
		await expect(
			notificationsService.createForAdministrators({ type: "system", title: "Off-site", data: {}, link: "//evil.example" }),
		).rejects.toMatchObject({ code: "validation.failed" });
		expect(await storedNotifications()).toEqual([]);
	});
});

describe("notificationsService new episode batch", () => {
	test("flushes the cached notification list of every viewer the new episode is announced to", async () => {
		await insertMetadata(db.client(), {
			id: "meta-episode",
			stableKey: "meta-episode",
			title: "Show",
			type: "tv_show",
			releaseDate: "2020-01-01",
		});
		// A default-list entry makes the profile a recipient without needing a media file.
		await seedDefaultListItem("profile-1", "meta-episode");
		const key = responseCacheKey({ pathWithQuery: "/v1/notifications", cookie: "c", profileId: "profile-1", auth: "", apiKey: "" });
		setCachedResponseBody(key, {
			etag: "e",
			body: new TextEncoder().encode("[]"),
			bodyByteLength: 2,
			expiresAt: Date.now() + 60_000,
			encoded: new Map(),
		});

		await notificationsService.notifyNewEpisode({ metadataId: "meta-episode", showTitle: "Show", seasonNumber: 1, episodeNumber: 2 });

		expect(getCachedResponseBody(key)).toBeUndefined();
		expect(await storedNotifications()).toEqual([
			expect.objectContaining({ userId: "user-1", profileId: "profile-1", type: "new_episode" }),
		]);
	});

	test("coalesces one hundred new episodes into one digest notification", async () => {
		await insertMetadata(db.client(), {
			id: "meta-bulk",
			stableKey: "meta-bulk",
			title: "Bulk Show",
			type: "tv_show",
			releaseDate: "2020-01-01",
		});
		await seedDefaultListItem("profile-1", "meta-bulk");

		await notificationsService.notifyNewEpisodes({
			metadataId: "meta-bulk",
			showTitle: "Bulk Show",
			episodes: Array.from({ length: 100 }, (_, index) => ({ seasonNumber: 1, episodeNumber: index + 1 })),
		});

		const rows = await storedNotifications();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			userId: "user-1",
			profileId: "profile-1",
			type: "new_episode_digest",
			title: "notification.new_episode_digest",
			link: "/details/meta-bulk",
			data: {
				code: "notification.new_episode_digest",
				metadataId: "meta-bulk",
				showTitle: "Bulk Show",
				count: 100,
				counts: { items: 100 },
				sample: ["S01E01", "S01E02", "S01E03", "S01E04", "S01E05"],
			},
		});
	});

	test("suppresses a repeated new episode inside the quiet window", async () => {
		await insertMetadata(db.client(), {
			id: "meta-repeat",
			stableKey: "meta-repeat",
			title: "Repeat Show",
			type: "tv_show",
			releaseDate: "2020-01-01",
		});
		await seedDefaultListItem("profile-1", "meta-repeat");
		const episode = { metadataId: "meta-repeat", showTitle: "Repeat Show", seasonNumber: 2, episodeNumber: 4 };

		await notificationsService.notifyNewEpisode(episode);
		await notificationsService.notifyNewEpisode(episode);

		expect(await storedNotifications()).toEqual([
			expect.objectContaining({ type: "new_episode", data: expect.objectContaining({ seasonNumber: 2, episodeNumber: 4 }) }),
		]);
	});

	test("announces the same episode again after the notification write fails", async () => {
		await insertMetadata(db.client(), {
			id: "meta-retry",
			stableKey: "meta-retry",
			title: "Retry Show",
			type: "tv_show",
			releaseDate: "2020-01-01",
		});
		await seedDefaultListItem("profile-1", "meta-retry");
		const episode = { metadataId: "meta-retry", showTitle: "Retry Show", seasonNumber: 3, episodeNumber: 7 };
		const failingInsert = stubMethod(notificationsRepository, "createBatch", () => Promise.reject(new Error("notification insert failed")));
		stubs.push(failingInsert);

		await expect(notificationsService.notifyNewEpisode(episode)).rejects.toMatchObject({ category: "internal" });
		failingInsert.restore();
		expect(await storedNotifications()).toEqual([]);

		await notificationsService.notifyNewEpisode(episode);

		expect(await storedNotifications()).toEqual([
			expect.objectContaining({ type: "new_episode", data: expect.objectContaining({ seasonNumber: 3, episodeNumber: 7 }) }),
		]);
	});
});

describe("notificationsService.getPage", () => {
	test("leaves out the types the profile has muted", async () => {
		await profilePreferencesRepository.applyUpdate({
			profileId: "profile-1",
			body: { mutedNotificationTypes: "system, new_episode" },
		});
		await insertNotifications(db.client(), [
			{ id: "n-system", userId: "user-1", profileId: "profile-1", type: "system", title: "Muted", data: {} },
			{ id: "n-episode", userId: "user-1", profileId: "profile-1", type: "new_episode", title: "Muted too", data: {} },
			{ id: "n-report", userId: "user-1", profileId: "profile-1", type: "bug-report", title: "Visible", data: {} },
		]);

		const page = await notificationsService.getPage({}, "user-1", "profile-1");

		expect(page.data.map((notification) => notification.id)).toEqual(["n-report"]);
	});
});

describe("notificationsService.getPage unread total from the unread cache", () => {
	beforeEach(() => {
		unreadCountCache.clear();
	});

	test("serves an empty unread page total of zero from the cache after the first read", async () => {
		const counts = trackNotificationCounts();
		try {
			const first = await notificationsService.getPage({ unreadOnly: true }, "user-1", "profile-1");
			expect(first.total).toBe(0);
			expect(first.data).toEqual([]);
			expect(counts.count()).toBe(1);

			counts.reset();
			const second = await notificationsService.getPage({ unreadOnly: true }, "user-1", "profile-1");
			expect(second.total).toBe(0);
			expect(second.data).toEqual([]);
			expect(counts.count()).toBe(0);
		} finally {
			counts.restore();
		}
	});

	test("serves the unread page total from the cache the unread count warmed, without another COUNT", async () => {
		await seedCachedPageRows();

		expect(await notificationsService.getUnreadCount("user-1", "profile-1")).toEqual({ count: 2 });

		const counts = trackNotificationCounts();
		try {
			const page = await notificationsService.getPage({ unreadOnly: true }, "user-1", "profile-1");

			expect(page.total).toBe(2);
			expect(page.data.map((notification) => notification.id)).toEqual(["cached-n2", "cached-n1"]);
			expect(counts.count()).toBe(0);
		} finally {
			counts.restore();
		}
	});

	test("recomputes the unread page total after mark-read drops the cached count", async () => {
		await seedCachedPageRows();

		expect((await notificationsService.getPage({ unreadOnly: true }, "user-1", "profile-1")).total).toBe(2);

		await notificationsService.markRead("cached-n2", "user-1", "profile-1");

		const page = await notificationsService.getPage({ unreadOnly: true }, "user-1", "profile-1");
		expect(page.total).toBe(1);
		expect(page.data.map((notification) => notification.id)).toEqual(["cached-n1"]);
	});

	test("recomputes the unread page total after a new notification arrives", async () => {
		await seedCachedPageRows();

		expect((await notificationsService.getPage({ unreadOnly: true }, "user-1", "profile-1")).total).toBe(2);

		const createdId = await notificationsService.create({
			userId: "user-1",
			profileId: "profile-1",
			type: "system",
			title: "Fresh",
			data: {},
		});

		if (createdId === null) throw new Error("create returned no notification id");

		const page = await notificationsService.getPage({ unreadOnly: true }, "user-1", "profile-1");
		expect(page.total).toBe(3);
		expect(page.data.map((notification) => notification.id)).toEqual([createdId, "cached-n2", "cached-n1"]);
	});
});

describe("notificationsService.getPage exact totals beside the unread cache", () => {
	beforeEach(() => {
		unreadCountCache.clear();
	});

	test("keeps exact COUNT totals for read-inclusive, type-filtered and muted pages", async () => {
		await seedCachedPageRows();
		const counts = trackNotificationCounts();
		try {
			const all = await notificationsService.getPage({}, "user-1", "profile-1");
			expect(all.total).toBe(3);
			expect(all.data.map((notification) => notification.id)).toEqual(["cached-n3-read", "cached-n2", "cached-n1"]);
			expect(counts.count()).toBe(1);

			counts.reset();
			const typed = await notificationsService.getPage({ unreadOnly: true, type: "system" }, "user-1", "profile-1");
			expect(typed.total).toBe(1);
			expect(typed.data.map((notification) => notification.id)).toEqual(["cached-n1"]);
			expect(counts.count()).toBe(1);

			await profilePreferencesRepository.applyUpdate({
				profileId: "profile-1",
				body: { mutedNotificationTypes: "system" },
			});
			counts.reset();
			const muted = await notificationsService.getPage({ unreadOnly: true }, "user-1", "profile-1");
			expect(muted.total).toBe(1);
			expect(muted.data.map((notification) => notification.id)).toEqual(["cached-n2"]);
			expect(counts.count()).toBe(1);
		} finally {
			counts.restore();
		}
	});

	test("drops the profile unread page total when an account notification is marked read", async () => {
		await insertNotifications(db.client(), [
			{
				id: "cached-profile",
				userId: "user-1",
				profileId: "profile-1",
				type: "system",
				title: "Profile",
				data: {},
				createdAt: new Date("2026-01-01T00:01:00.000Z"),
			},
			{
				id: "cached-account",
				userId: "user-1",
				profileId: null,
				type: "bug-report",
				title: "Account",
				data: {},
				createdAt: new Date("2026-01-01T00:02:00.000Z"),
			},
		]);

		expect((await notificationsService.getPage({ unreadOnly: true }, "user-1", "profile-1")).total).toBe(2);

		await notificationsService.markRead("cached-account", "user-1");

		const profilePage = await notificationsService.getPage({ unreadOnly: true }, "user-1", "profile-1");
		expect(profilePage.total).toBe(1);
		expect(profilePage.data.map((notification) => notification.id)).toEqual(["cached-profile"]);

		const accountPage = await notificationsService.getPage({ unreadOnly: true }, "user-1");
		expect(accountPage.total).toBe(0);
		expect(accountPage.data).toEqual([]);
	});

	test("settles on the marked-read total after a concurrent page read and mark-read", async () => {
		await seedCachedPageRows();
		await insertNotifications(db.client(), {
			id: "cached-n4",
			userId: "user-1",
			profileId: "profile-1",
			type: "system",
			title: "Four",
			data: {},
			createdAt: new Date("2026-01-01T00:05:00.000Z"),
		});
		expect((await notificationsService.getPage({ unreadOnly: true }, "user-1", "profile-1")).total).toBe(3);

		const [concurrent] = await Promise.all([
			notificationsService.getPage({ unreadOnly: true }, "user-1", "profile-1"),
			notificationsService.markRead("cached-n4", "user-1", "profile-1"),
		]);
		expect(concurrent.total === 2 || concurrent.total === 3).toBe(true);

		const settled = await notificationsService.getPage({ unreadOnly: true }, "user-1", "profile-1");
		expect(settled.total).toBe(2);
		expect(settled.data.map((notification) => notification.id)).toEqual(["cached-n2", "cached-n1"]);
	});
});

describe("notificationsService.createForAdministrators", () => {
	test("creates one notification per administrator, attributed to the reporting plugin", async () => {
		await notificationsService.createForAdministrators(
			{ type: "bug-report", title: "Playback stutters" },
			{ sourcePluginId: "org.reelvault.bug-reports" },
		);

		const rows = await storedNotifications();
		expect(rows.map((row) => row.userId).toSorted()).toEqual(["admin-1", "admin-2"]);
		expect(rows).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ type: "bug-report", title: "Playback stutters", sourcePluginId: "org.reelvault.bug-reports" }),
			]),
		);
	});

	test("passes every administrator to the batched fan-out and propagates its error", async () => {
		const failure = new Error("fan-out failed");
		const stub = stubMethod(notificationsService, "createForUsers", () => Promise.reject(failure));
		stubs.push(stub);

		await expect(notificationsService.createForAdministrators({ type: "bug-report", title: "Subtitles drift" })).rejects.toBe(failure);
		expect(stub.calls[0]?.[0]).toEqual(["admin-1", "admin-2"]);
	});
});

describe("notificationsService.createForUsers", () => {
	test("stores five administrators' notifications with one insert and one flush, without a preference query", async () => {
		const ids = await insertFiveAdmins();
		const sql = trackFanoutSql();
		const epochBefore = responseBodyEpoch();
		let notified: number;
		try {
			notified = await notificationsService.createForUsers(ids, { type: "update_available", title: "Update", data: {} });
		} finally {
			sql.restore();
		}

		expect(notified).toBe(5);
		expect(sql.counts).toEqual({ inserts: 1, preferenceSelects: 0 });
		expect(responseBodyEpoch()).toBe(epochBefore + 1);
		expect((await storedNotifications()).map((row) => row.userId).toSorted()).toEqual(ids.toSorted());
	});

	test("two hundred forty events flush bodies once per event, not once per recipient", async () => {
		const ids = await insertFiveAdmins();
		const epochBefore = responseBodyEpoch();
		const sql = trackFanoutSql();
		try {
			for (let event = 0; event < 240; event++) {
				await notificationsService.createForUsers(ids, { type: "update_available", title: `Event ${event}`, data: { event } });
			}
		} finally {
			sql.restore();
		}

		expect(responseBodyEpoch() - epochBefore).toBe(240);
		expect(sql.counts.inserts).toBe(240);
		expect(await storedNotifications()).toHaveLength(1200);
	});

	test("a failing recipient insert leaves the other recipients stored and rethrows", async () => {
		const ids = await insertFiveAdmins();
		const batchFailure = new Error("batch insert failed");
		const rowFailure = new Error("admin-1 insert failed");
		const realCreate = notificationsRepository.createWithDeliveries.bind(notificationsRepository);
		stubs.push(stubMethod(notificationsRepository, "createBatch", () => Promise.reject(batchFailure)));
		stubs.push(
			stubMethod(notificationsRepository, "createWithDeliveries", (...args: Parameters<typeof realCreate>) => {
				if (args[0].userId === "admin-1") return Promise.reject(rowFailure);

				return realCreate(...args);
			}),
		);

		await expect(notificationsService.createForUsers(ids, { type: "update_available", title: "Notice", data: {} })).rejects.toBe(
			batchFailure,
		);
		expect((await storedNotifications()).map((row) => row.userId).toSorted()).toEqual(["admin-2", "admin-3", "admin-4", "admin-5"]);
	});

	test("an account-level fan-out is delivered even when one of the user's profiles mutes the type", async () => {
		const ids = await insertFiveAdmins();
		await insertProfiles(db.client(), { id: "admin-1-profile", userId: "admin-1", name: "Default" });
		await profilePreferencesRepository.applyUpdate({ profileId: "admin-1-profile", body: { mutedNotificationTypes: "system" } });
		const sendToUser = stubMethod(realtimeService, "sendToUser", () => 1);
		stubs.push(sendToUser);

		await notificationsService.createForUsers(ids, { type: "update_available", title: "Notice", data: {} });

		expect(sendToUser.calls.map((call) => call[0])).toEqual(ids);
		expect((await storedNotifications()).map((row) => row.userId).toSorted()).toEqual(ids.toSorted());
	});

	test("a profile-scoped fan-out mutes only the addressed profile and reads its override once", async () => {
		await insertProfiles(db.client(), [
			{ id: "admin-1-muted", userId: "admin-1", name: "Muted" },
			{ id: "admin-1-open", userId: "admin-1", name: "Open" },
		]);
		await profilePreferencesRepository.applyUpdate({ profileId: "admin-1-muted", body: { mutedNotificationTypes: "system" } });
		const sendToProfile = stubMethod(realtimeService, "sendToProfile", () => 1);
		stubs.push(sendToProfile);
		const sql = trackFanoutSql();
		try {
			await notificationsService.createForUsers(["admin-1"], {
				type: "update_available",
				title: "Notice",
				data: {},
				profileId: "admin-1-muted",
			});
		} finally {
			sql.restore();
		}

		expect(sendToProfile.calls).toEqual([]);
		expect(sql.counts).toEqual({ inserts: 1, preferenceSelects: 1 });
		expect((await storedNotifications()).map((row) => row.profileId)).toEqual(["admin-1-muted"]);

		await notificationsService.createForUsers(["admin-1"], {
			type: "update_available",
			title: "Notice",
			data: {},
			profileId: "admin-1-open",
		});

		expect(sendToProfile.calls.map((call) => call[0])).toEqual(["admin-1-open"]);
	});

	test("drops the recipient's cached account notification body and reads the stored row", async () => {
		const ids = await insertFiveAdmins();
		const key = responseCacheKey({ pathWithQuery: "/v1/notifications", cookie: "admin-1-session", profileId: "", auth: "", apiKey: "" });
		setCachedResponseBody(key, {
			etag: "stale",
			body: new TextEncoder().encode("[]"),
			bodyByteLength: 2,
			expiresAt: Date.now() + 60_000,
			encoded: new Map(),
		});

		await notificationsService.createForUsers(ids, { type: "update_available", title: "Notice", data: {} });

		expect(getCachedResponseBody(key)).toBeUndefined();
		expect((await notificationsService.getAll("admin-1")).map((notification) => notification.title)).toEqual(["Notice"]);
	});
});

describe("notificationsService.createForUsers quota", () => {
	test("caps a plugin fan-out at the remaining daily slots instead of overshooting per recipient", async () => {
		const ids = await insertFiveAdmins();
		const now = new Date();
		const max = serverConfig.plugins.notifications.maxPerDayPerPlugin;
		await insertNotifications(
			db.client(),
			Array.from({ length: max - 1 }, (_, index) => ({
				id: `quota-${index}`,
				userId: "admin-1",
				type: "system",
				title: `Quota ${index}`,
				data: {},
				sourcePluginId: "quota-plugin",
				createdAt: now,
				updatedAt: now,
			})),
		);

		await expect(
			notificationsRepository.countCreatedByPluginSince("quota-plugin", new Date(new Date().setHours(0, 0, 0, 0))),
		).resolves.toBe(max - 1);
		await expect(
			notificationsService.createForUsers(
				ids.slice(0, 3),
				{ type: "system", title: "One more", data: {} },
				{ sourcePluginId: "quota-plugin" },
			),
		).rejects.toMatchObject({ code: "plugin.notifications.rate_limited" });

		const pluginRows = (await storedNotifications()).filter((row) => row.sourcePluginId === "quota-plugin");
		expect(pluginRows).toHaveLength(max);
		expect(pluginRows.filter((row) => row.title === "One more")).toHaveLength(1);
	});
});

describe("notificationsService new episode delivery", () => {
	test("a new episode reaches a default-list profile as a live notification event", async () => {
		// An earlier test mutes new_episode for this profile; this one needs it unmuted.
		await profilePreferencesRepository.applyUpdate({ profileId: "profile-1", body: { mutedNotificationTypes: "" } });
		await insertMovieMediaFile(db.client(), "/media/Show (2020)/episode.mkv", "meta-1");
		await seedDefaultListItem("profile-1", "meta-1");
		const sendToProfile = stubMethod(realtimeService, "sendToProfile", () => 1);
		stubs.push(sendToProfile);

		await notificationsService.notifyNewEpisode({
			metadataId: "meta-1",
			showTitle: "Show",
			seasonNumber: 1,
			episodeNumber: 2,
		});

		// The live event is detached: one macrotask lets its muted-types read finish.
		await Bun.sleep(0);

		expect(sendToProfile.calls).toMatchObject([
			["profile-1", "notification:created", { userId: "user-1", profileId: "profile-1", type: "new_episode", link: "/details/meta-1" }],
		]);
	});
});

async function seedWatchingProfile(userId: string, profileId: string, metadataId: string): Promise<void> {
	await insertUsers(db.client(), { id: userId, name: userId, email: `${userId}@example.com`, emailVerified: true });
	await insertProfiles(db.client(), { id: profileId, userId, name: profileId });
	await seedDefaultListItem(profileId, metadataId);
}

async function seedShow(metadataId: string): Promise<void> {
	await insertMetadata(db.client(), {
		id: metadataId,
		stableKey: metadataId,
		title: "Fanout Show",
		type: "tv_show",
		releaseDate: "2020-01-01",
	});
}

describe("notificationsService new episode fan-out muted types", () => {
	test("stores a row for every recipient and interrupts only the profiles that have not muted the episode", async () => {
		await seedShow("meta-fanout-mixed");
		await seedWatchingProfile("fanout-open-user", "fanout-open", "meta-fanout-mixed");
		await seedWatchingProfile("fanout-type-user", "fanout-type-muted", "meta-fanout-mixed");
		await seedWatchingProfile("fanout-category-user", "fanout-category-muted", "meta-fanout-mixed");
		await seedWatchingProfile("fanout-other-user", "fanout-other-muted", "meta-fanout-mixed");
		await seedWatchingProfile("fanout-blank-user", "fanout-blank", "meta-fanout-mixed");
		await profilePreferencesRepository.applyUpdate({
			profileId: "fanout-type-muted",
			body: { mutedNotificationTypes: " system , new_episode , system " },
		});
		await profilePreferencesRepository.applyUpdate({ profileId: "fanout-category-muted", body: { mutedNotificationTypes: "library" } });
		await profilePreferencesRepository.applyUpdate({
			profileId: "fanout-other-muted",
			body: { mutedNotificationTypes: "system, update_available" },
		});
		// A stored empty override reads exactly like having no override at all.
		await insertProfilePreferenceOverrides(db.client(), {
			profileId: "fanout-blank",
			key: "mutedNotificationTypes",
			value: "",
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		const sendToProfile = stubMethod(realtimeService, "sendToProfile", () => 1);
		stubs.push(sendToProfile);

		await notificationsService.notifyNewEpisode({
			metadataId: "meta-fanout-mixed",
			showTitle: "Fanout Show",
			seasonNumber: 1,
			episodeNumber: 2,
		});

		expect((await storedNotifications()).map((row) => `${row.profileId}:${row.type}`).toSorted()).toEqual([
			"fanout-blank:new_episode",
			"fanout-category-muted:new_episode",
			"fanout-open:new_episode",
			"fanout-other-muted:new_episode",
			"fanout-type-muted:new_episode",
		]);
		expect(sendToProfile.calls.map((call) => String(call[0])).toSorted()).toEqual(["fanout-blank", "fanout-open", "fanout-other-muted"]);
	});

	test("excludes a category-muted recipient from the digest while the open recipient is queued for it", async () => {
		systemSettingsStore.setRuntimeValue("notifications.digestWindowMinutes", 60);
		await seedShow("meta-fanout-digest");
		await seedWatchingProfile("fanout-digest-open-user", "fanout-digest-open", "meta-fanout-digest");
		await seedWatchingProfile("fanout-digest-muted-user", "fanout-digest-muted", "meta-fanout-digest");
		await profilePreferencesRepository.applyUpdate({ profileId: "fanout-digest-muted", body: { mutedNotificationTypes: "library" } });
		const sendToProfile = stubMethod(realtimeService, "sendToProfile", () => 1);
		stubs.push(sendToProfile);

		await notificationsService.notifyNewEpisode({
			metadataId: "meta-fanout-digest",
			showTitle: "Fanout Show",
			seasonNumber: 1,
			episodeNumber: 3,
		});

		expect((await storedNotifications()).map((row) => `${row.profileId}:${row.type}`).toSorted()).toEqual([
			"fanout-digest-muted:new_episode",
			"fanout-digest-open:new_episode",
		]);
		expect(sendToProfile.calls).toEqual([]);

		await notificationsService.drainPendingDeliveries(new Date(Date.now() + 61 * 60_000));

		const digests = (await storedNotifications()).filter((row) => row.type === "notification_digest");
		expect(digests.map((row) => row.userId)).toEqual(["fanout-digest-open-user"]);
		expect(sendToProfile.calls.map((call) => call[0])).toEqual(["fanout-digest-open"]);
	});
});

describe("notificationsService new episode fan-out at scale", () => {
	test("reads muted types for five hundred and one recipients with one preference query", async () => {
		await seedShow("meta-fanout-big");
		const indexes = Array.from({ length: 501 }, (_, index) => index);
		await insertUsers(
			db.client(),
			indexes.map((index) => ({
				id: `fanout-big-user-${index}`,
				name: `User ${index}`,
				email: `fanout-big-user-${index}@example.com`,
				emailVerified: true,
			})),
		);
		await insertProfiles(
			db.client(),
			indexes.map((index) => ({ id: `fanout-big-profile-${index}`, userId: `fanout-big-user-${index}`, name: `Profile ${index}` })),
		);
		const fanoutWhen = new Date("2026-01-01T00:00:00Z");
		await insertPlaylists(
			db.client(),
			indexes.map((index) => ({
				id: `list-fanout-big-${index}`,
				profileId: `fanout-big-profile-${index}`,
				kind: "watchlist" as const,
				name: null,
				description: null,
				autoRemoveWatched: true,
				createdAt: fanoutWhen,
				updatedAt: fanoutWhen,
			})),
		);
		await insertPlaylistItems(
			db.client(),
			indexes.map((index) => ({
				id: `list-fanout-big-item-${index}`,
				playlistId: `list-fanout-big-${index}`,
				metadataId: "meta-fanout-big",
				position: 0,
				addedAt: fanoutWhen,
			})),
		);
		await profilePreferencesRepository.applyUpdate({ profileId: "fanout-big-profile-250", body: { mutedNotificationTypes: "library" } });
		await profilePreferencesRepository.applyUpdate({
			profileId: "fanout-big-profile-500",
			body: { mutedNotificationTypes: "new_episode" },
		});
		const sendToProfile = stubMethod(realtimeService, "sendToProfile", () => 1);
		stubs.push(sendToProfile);
		const sql = trackFanoutSql();
		try {
			await notificationsService.notifyNewEpisode({
				metadataId: "meta-fanout-big",
				showTitle: "Fanout Show",
				seasonNumber: 1,
				episodeNumber: 4,
			});
		} finally {
			sql.restore();
		}

		expect(sql.counts).toEqual({ inserts: 1, preferenceSelects: 1 });
		expect(await storedNotifications()).toHaveLength(501);
		const delivered = sendToProfile.calls.map((call) => call[0]);
		expect(delivered).toHaveLength(499);
		expect(delivered).toContain("fanout-big-profile-0");
		expect(delivered).not.toContain("fanout-big-profile-250");
		expect(delivered).not.toContain("fanout-big-profile-500");
	});

	test("stores nothing and reads no preferences when nobody watches the show", async () => {
		await seedShow("meta-fanout-empty");
		const sendToProfile = stubMethod(realtimeService, "sendToProfile", () => 1);
		stubs.push(sendToProfile);
		const sql = trackFanoutSql();
		try {
			await notificationsService.notifyNewEpisode({
				metadataId: "meta-fanout-empty",
				showTitle: "Fanout Show",
				seasonNumber: 1,
				episodeNumber: 5,
			});
		} finally {
			sql.restore();
		}

		expect(sql.counts).toEqual({ inserts: 0, preferenceSelects: 0 });
		expect(await storedNotifications()).toEqual([]);
		expect(sendToProfile.calls).toEqual([]);
	});
});

describe("notificationsService fan-out push delivery", () => {
	test("an account fan-out sends each recipient to every device of their account with batched push-device reads, not one per recipient", async () => {
		systemSettingsStore.setParsedRuntimeValue("notifications.pushEnabled", true);
		await insertPushDevices(db.client(), [
			pushDeviceSeed("device-a", "user-1", "ExponentPushToken[a]"),
			pushDeviceSeed("device-b", "user-1", "ExponentPushToken[b]"),
			pushDeviceSeed("device-c", "admin-1", "ExponentPushToken[c]"),
		]);
		const batches = stubExpoPush();
		const selects = await countPushDeviceSelectsDuring(async () => {
			await notificationsService.createForUsers(["user-1", "admin-1", "admin-2"], { type: "update_available", title: "Update", data: {} });
			await waitForPushMessages(batches, 3);
		});

		expect(selects).toBe(2);
		expect(await tokensByRecipient(batches)).toEqual({
			"admin-1|": ["ExponentPushToken[c]"],
			"user-1|": ["ExponentPushToken[a]", "ExponentPushToken[b]"],
		});
		const rows = await storedNotifications();
		expect(rows.map((row) => row.userId).toSorted()).toEqual(["admin-1", "admin-2", "user-1"]);
		const userOneNotification = rows.find((row) => row.userId === "user-1");
		expect(batches.flat().find((message) => message.to === "ExponentPushToken[a]")).toEqual({
			to: "ExponentPushToken[a]",
			title: "ReelVault",
			body: "You have a new notification.",
			data: { notificationId: userOneNotification?.id, type: "update_available", link: null },
			sound: "default",
		});
	});

	test("a new-episode fan-out sends each profile only its own devices with batched push-device reads, not one per recipient", async () => {
		systemSettingsStore.setParsedRuntimeValue("notifications.pushEnabled", true);
		await seedShow("meta-push-profile");
		await seedWatchingProfile("fanout-push-user-1", "fanout-push-profile-1", "meta-push-profile");
		await seedWatchingProfile("fanout-push-user-2", "fanout-push-profile-2", "meta-push-profile");
		await insertProfiles(db.client(), { id: "fanout-push-profile-other", userId: "fanout-push-user-1", name: "Other" });
		await insertPushDevices(db.client(), [
			pushDeviceSeed("device-a", "fanout-push-user-1", "ExponentPushToken[a]", "fanout-push-profile-1"),
			pushDeviceSeed("device-b", "fanout-push-user-1", "ExponentPushToken[b]", "fanout-push-profile-other"),
			pushDeviceSeed("device-c", "fanout-push-user-1", "ExponentPushToken[c]"),
			pushDeviceSeed("device-d", "fanout-push-user-2", "ExponentPushToken[d]", "fanout-push-profile-2"),
			pushDeviceSeed("device-e", "fanout-push-user-2", "ExponentPushToken[e]"),
		]);
		const batches = stubExpoPush();
		const selects = await countPushDeviceSelectsDuring(async () => {
			await notificationsService.notifyNewEpisode({
				metadataId: "meta-push-profile",
				showTitle: "Push Show",
				seasonNumber: 1,
				episodeNumber: 2,
			});
			await waitForPushMessages(batches, 2);
		});

		expect(selects).toBe(2);
		expect(await tokensByRecipient(batches)).toEqual({
			"fanout-push-user-1|fanout-push-profile-1": ["ExponentPushToken[a]"],
			"fanout-push-user-2|fanout-push-profile-2": ["ExponentPushToken[d]"],
		});
	});

	test("a fan-out naming an account twice stores and pushes to it once", async () => {
		systemSettingsStore.setParsedRuntimeValue("notifications.pushEnabled", true);
		await insertPushDevices(db.client(), [
			pushDeviceSeed("device-a", "user-1", "ExponentPushToken[a]"),
			pushDeviceSeed("device-b", "admin-1", "ExponentPushToken[b]"),
		]);
		const batches = stubExpoPush();
		const selects = await countPushDeviceSelectsDuring(async () => {
			await notificationsService.createForUsers(["user-1", "user-1", "admin-1", "user-1"], {
				type: "update_available",
				title: "Update",
				data: {},
			});
			await waitForPushMessages(batches, 2);
		});

		expect(selects).toBe(2);
		expect(await tokensByRecipient(batches)).toEqual({
			"admin-1|": ["ExponentPushToken[b]"],
			"user-1|": ["ExponentPushToken[a]"],
		});
		expect(await storedNotifications()).toHaveLength(2);
	});

	test("an account fan-out packs two recipients into full batches of at most one hundred messages", async () => {
		systemSettingsStore.setParsedRuntimeValue("notifications.pushEnabled", true);
		const padded = (index: number): string => String(index).padStart(2, "0");
		await insertPushDevices(db.client(), [
			...Array.from({ length: 60 }, (_, index) =>
				pushDeviceSeed(`user-device-${padded(index)}`, "user-1", `ExponentPushToken[user-${padded(index)}]`),
			),
			...Array.from({ length: 60 }, (_, index) =>
				pushDeviceSeed(`admin-device-${padded(index)}`, "admin-1", `ExponentPushToken[admin-${padded(index)}]`),
			),
		]);
		const batches = stubExpoPush();

		await notificationsService.createForUsers(["user-1", "admin-1"], { type: "update_available", title: "Update", data: {} });
		await waitForPushMessages(batches, 120);

		expect(batches.map((messages) => messages.length)).toEqual([100, 20]);
		const tokens = batches.flat().map((message) => message.to);
		expect(tokens[59]).toBe("ExponentPushToken[user-59]");
		expect(tokens[60]).toBe("ExponentPushToken[admin-00]");
		expect(tokens[99]).toBe("ExponentPushToken[admin-39]");
		expect(tokens[119]).toBe("ExponentPushToken[admin-59]");
	});
});

describe("notificationsService fan-out push guards", () => {
	test("a fan-out while push is off sends nothing and reads no push devices", async () => {
		systemSettingsStore.setParsedRuntimeValue("notifications.pushEnabled", false);
		await insertPushDevices(db.client(), [
			pushDeviceSeed("device-a", "user-1", "ExponentPushToken[a]"),
			pushDeviceSeed("device-b", "admin-1", "ExponentPushToken[b]"),
		]);
		const batches = stubExpoPush();
		const selects = await countPushDeviceSelectsDuring(async () => {
			await notificationsService.createForUsers(["user-1", "admin-1"], { type: "update_available", title: "Update", data: {} });
			await Bun.sleep(0);
		});

		expect(selects).toBe(0);
		expect(batches).toEqual([]);
		expect((await selectPushDevices(db.client())).map((row) => row.id)).toEqual(["device-a", "device-b"]);
	});

	test("a device deleted during the first push of a fan-out still receives its recipient's batch and stays deleted", async () => {
		systemSettingsStore.setParsedRuntimeValue("notifications.pushEnabled", true);
		await insertPushDevices(db.client(), [
			pushDeviceSeed("device-a", "user-1", "ExponentPushToken[a]", null, 2),
			pushDeviceSeed("device-b", "user-1", "ExponentPushToken[b]", null, 2),
			pushDeviceSeed("device-c", "admin-1", "ExponentPushToken[c]", null, 2),
		]);
		let deleted = false;
		const batches = stubExpoPush(async () => {
			if (!deleted) {
				deleted = true;
				await pushDevicesRepository.deleteById("device-c");
			}
		});

		await notificationsService.createForUsers(["user-1", "admin-1"], { type: "update_available", title: "Update", data: {} });
		await waitForPushMessages(batches, 3);

		let rows: Awaited<ReturnType<typeof selectPushDevices>> = [];
		for (let attempt = 0; attempt < 1000; attempt++) {
			rows = await selectPushDevices(db.client());
			if (rows.length === 2 && rows.every((row) => row.failureCount === 0)) break;
			await Bun.sleep(1);
		}

		expect(await tokensByRecipient(batches)).toEqual({
			"admin-1|": ["ExponentPushToken[c]"],
			"user-1|": ["ExponentPushToken[a]", "ExponentPushToken[b]"],
		});
		expect(rows.map((row) => [row.id, row.failureCount])).toEqual([
			["device-a", 0],
			["device-b", 0],
		]);
	});
});

describe("notificationsService created-event dispatch", () => {
	test("a created notification with every dispatch unconfigured stores the row and reaches no external transport", async () => {
		systemSettingsStore.setParsedRuntimeValue("notifications.pushEnabled", false);
		await insertPushDevices(db.client(), [pushDeviceSeed("device-a", "user-1", "ExponentPushToken[a]", "profile-1")]);
		const batches = stubExpoPush();
		const webhookUrls: string[] = [];
		stubs.push(
			stubMethod(webhookTransport, "fetch", (url: string) => {
				webhookUrls.push(url);

				return Promise.resolve(new Response("ok", { status: 200 }));
			}),
		);

		await notificationsService.create({
			userId: "user-1",
			profileId: "profile-1",
			type: "new_episode",
			title: "New episode",
			message: "Ready",
			link: "/details/show-1",
			data: { showTitle: "Show" },
		});
		await Bun.sleep(10);

		const rows = await storedNotifications();
		expect(rows.map((row) => [row.userId, row.profileId, row.type, row.title])).toEqual([
			["user-1", "profile-1", "new_episode", "New episode"],
		]);
		expect(batches).toEqual([]);
		expect(webhookUrls).toEqual([]);
	});

	test("a created notification reaches the plugin subscriber, channel, webhook and push when all are configured", async () => {
		systemSettingsStore.setParsedRuntimeValue("notifications.pushEnabled", true);
		systemSettingsStore.setRuntimeValue("notifications.webhookUrl", "https://hooks.example.com/notify");
		systemSettingsStore.setRuntimeValue("notifications.webhookTypes", "new_episode");
		await insertPushDevices(db.client(), [pushDeviceSeed("device-a", "user-1", "ExponentPushToken[a]", "profile-1")]);
		const batches = stubExpoPush();
		const pluginPayloads: Array<PluginEventPayload<"notification.created">> = [];
		const stopPlugin = pluginEventBus.on("emit-test", "notification.created", (payload) => {
			pluginPayloads.push(payload);
		});
		const channelPayloads: OutgoingNotification[] = [];
		const stopChannel = registerNotificationChannel("emit-test-plugin", {
			id: "chan-1",
			deliver: (notification) => {
				channelPayloads.push(structuredClone(notification));

				return Promise.resolve();
			},
		});
		const webhookCalls: Array<{ url: string; body: string }> = [];
		stubs.push(
			stubMethod(webhookTransport, "fetch", (url: string, init: RequestInit) => {
				webhookCalls.push({ url, body: typeof init.body === "string" ? init.body : "" });

				return Promise.resolve(new Response("ok", { status: 200 }));
			}),
		);

		try {
			await notificationsService.create({
				userId: "user-1",
				profileId: "profile-1",
				type: "new_episode",
				title: "New episode",
				message: "Ready",
				link: "/details/show-1",
				data: { showTitle: "Show" },
			});
			await waitFor(() => pluginPayloads.length > 0 && channelPayloads.length > 0 && webhookCalls.length > 0);
			await waitForPushMessages(batches, 1);
		} finally {
			stopPlugin();
			stopChannel();
		}

		const [stored] = await storedNotifications();
		const payload = pluginPayloads[0];
		expect(payload?.notificationId).toBe(stored?.id);
		expect(payload?.userId).toBe("user-1");
		expect(payload?.profileId).toBe("profile-1");
		expect(payload?.type).toBe("new_episode");
		expect(payload?.title).toBe("New episode");
		expect(payload?.message).toBe("Ready");
		expect(payload?.link).toBe("/details/show-1");
		expect(payload?.data).toEqual({ showTitle: "Show" });
		expect(payload?.payloadVersion).toBe(1);

		expect(channelPayloads[0]?.id).toBe(stored?.id);
		expect(channelPayloads[0]?.title).toBe("New episode");
		expect(channelPayloads[0]?.type).toBe("new_episode");

		const webhookBody = JSON.parse(webhookCalls[0]?.body ?? "{}") as Record<string, unknown>;
		expect(webhookCalls[0]?.url).toBe("https://hooks.example.com/notify");
		expect(webhookBody.id).toBe(stored?.id);
		expect(webhookBody.type).toBe("new_episode");
		expect(webhookBody.title).toBe("New episode");

		expect(batches.flat().map((message) => message.to)).toEqual(["ExponentPushToken[a]"]);
	});
});

describe("notificationsService delivery policy", () => {
	test("a category opt-out drops live delivery for that category only", async () => {
		systemSettingsStore.setRuntimeValue("notifications.disabledCategories", ["library"]);
		const sendToUser = stubMethod(realtimeService, "sendToUser", () => 1);
		stubs.push(sendToUser);

		await notificationsService.create({ userId: "user-1", type: "new_episode", title: "New episode", data: {} });
		await notificationsService.create({ userId: "user-1", type: "update_available", title: "Update", data: {} });

		expect(sendToUser.calls.map((call) => (call[2] as { type: string }).type)).toEqual(["update_available"]);
	});

	test("a critical failure still reaches the user inside quiet hours with every category disabled", async () => {
		systemSettingsStore.setRuntimeValues({
			"notifications.disabledCategories": ["library", "playback", "system", "plugins", "security"],
			"notifications.quietHoursStart": "00:00",
			"notifications.quietHoursEnd": "23:59",
		});
		const sendToUser = stubMethod(realtimeService, "sendToUser", () => 1);
		stubs.push(sendToUser);

		await notificationsService.create({ userId: "user-1", type: "worker_failed", title: "Job failed", data: {} });

		expect(sendToUser.calls.map((call) => (call[2] as { type: string }).type)).toEqual(["worker_failed"]);
	});
});

describe("notificationsService quiet-hours flush", () => {
	function queueQuietHours(): void {
		const start = new Date(Date.now() - 60 * 60_000);
		const end = new Date(Date.now() + 60 * 60_000);
		const fmt = (date: Date) => `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
		systemSettingsStore.setRuntimeValues({
			"notifications.digestWindowMinutes": 0,
			"notifications.quietHoursStart": fmt(start),
			"notifications.quietHoursEnd": fmt(end),
		});
	}

	async function createQueued(title: string, type = "new_episode"): Promise<string> {
		const id = await notificationsService.create({ userId: "user-1", profileId: "profile-1", type, title, data: {} });
		if (id === null) throw new Error("create returned no notification id");

		return id;
	}

	test("suppresses the realtime event of the type muted before the flush and delivers the rest of the window", async () => {
		queueQuietHours();
		await createQueued("Episode");
		await createQueued("Library", "library_added");
		await profilePreferencesRepository.applyUpdate({ profileId: "profile-1", body: { mutedNotificationTypes: "new_episode" } });
		const sendToProfile = stubMethod(realtimeService, "sendToProfile", () => 1);
		stubs.push(sendToProfile);

		await notificationsService.drainPendingDeliveries(new Date(Date.now() + 2 * 60 * 60_000));

		expect(sendToProfile.calls.map((call) => (call[2] as { type: string }).type)).toEqual(["library_added"]);
		expect((await storedNotifications()).map((row) => row.type).toSorted()).toEqual(["library_added", "new_episode"]);
	});

	test("delivers a flushed window whose category was muted after queueing, because delivery mutes by type", async () => {
		queueQuietHours();
		await createQueued("Episode");
		await createQueued("Library", "library_added");
		await profilePreferencesRepository.applyUpdate({ profileId: "profile-1", body: { mutedNotificationTypes: "library" } });
		const sendToProfile = stubMethod(realtimeService, "sendToProfile", () => 1);
		stubs.push(sendToProfile);

		await notificationsService.drainPendingDeliveries(new Date(Date.now() + 2 * 60 * 60_000));

		expect(sendToProfile.calls.map((call) => (call[2] as { type: string }).type)).toEqual(["new_episode", "library_added"]);
	});

	test("keeps delivering the flushed window after a delivery mutes its type", async () => {
		queueQuietHours();
		await createQueued("One");
		await createQueued("Two");
		await createQueued("Three");
		let write: ReturnType<typeof profilePreferencesRepository.applyUpdate> | undefined;
		const sendToProfile = stubMethod(realtimeService, "sendToProfile", () => {
			write ??= profilePreferencesRepository.applyUpdate({ profileId: "profile-1", body: { mutedNotificationTypes: "new_episode" } });

			return 1;
		});
		stubs.push(sendToProfile);

		await notificationsService.drainPendingDeliveries(new Date(Date.now() + 2 * 60 * 60_000));
		if (!write) throw new Error("delivery never started the preference write");
		await write;

		expect(sendToProfile.calls.map((call) => (call[2] as { type: string }).type)).toEqual(["new_episode", "new_episode", "new_episode"]);
		expect(await profilePreferencesRepository.getMutedNotificationTypes({ profileId: "profile-1" })).toEqual(["new_episode"]);
	});

	test("delivers nothing when a flush finds no queued window", async () => {
		const sendToProfile = stubMethod(realtimeService, "sendToProfile", () => 1);
		stubs.push(sendToProfile);

		await notificationsService.drainPendingDeliveries(new Date(Date.now() + 2 * 60 * 60_000));

		expect(sendToProfile.calls).toEqual([]);
		expect(await storedNotifications()).toEqual([]);
	});
});

describe("notificationsService pending deliveries", () => {
	/** Queues one new episode for the digest window, so a drain past the window delivers it as a digest. */
	async function queueDigestEpisode(id: string, showTitle: string): Promise<void> {
		systemSettingsStore.setRuntimeValue("notifications.digestWindowMinutes", 60);
		await insertMetadata(db.client(), { id, stableKey: id, title: showTitle, type: "tv_show", releaseDate: "2020-01-01" });
		await seedDefaultListItem("profile-1", id);
		await notificationsService.notifyNewEpisode({ metadataId: id, showTitle, seasonNumber: 1, episodeNumber: 1 });
	}

	function afterWindow(): Date {
		return new Date(Date.now() + 61 * 60_000);
	}

	test("delivers a digest only once a drain passes its window, and retires its delivery row", async () => {
		await queueDigestEpisode("meta-window", "Window Show");
		expect((await storedNotifications()).map((row) => row.type)).toEqual(["new_episode"]);

		await notificationsService.drainPendingDeliveries(new Date());
		expect((await storedNotifications()).filter((row) => row.type === "notification_digest")).toEqual([]);

		await notificationsService.drainPendingDeliveries(afterWindow());

		const digests = (await storedNotifications()).filter((row) => row.type === "notification_digest");
		expect(digests).toMatchObject([{ userId: "user-1", profileId: "profile-1", data: { code: "notification.digest", count: 1 } }]);
		expect((await selectNotificationDeliveries(db.client())).map((row) => [row.channel, row.status])).toEqual([["digest", "delivered"]]);
	});

	test("a digest queued before a worker restart delivers when the restarted worker drains past its window", async () => {
		await queueDigestEpisode("meta-restart", "Restart Show");

		await notificationsService.stopNotificationDeliveries();
		notificationsService.startNotificationDeliveries();
		try {
			await notificationsService.drainPendingDeliveries(afterWindow());
		} finally {
			await notificationsService.stopNotificationDeliveries();
		}

		const digests = (await storedNotifications()).filter((row) => row.type === "notification_digest");
		expect(digests).toMatchObject([{ userId: "user-1", profileId: "profile-1", data: { code: "notification.digest", count: 1 } }]);
	});

	test("stopping the delivery worker waits for a digest write still in flight", async () => {
		await queueDigestEpisode("meta-in-flight", "In Flight Show");
		const create = notificationsRepository.createWithDeliveries.bind(notificationsRepository);
		// The write settles on a later macrotask: only a stop that waits for it finds the digest row.
		stubs.push(
			stubMethod(notificationsRepository, "createWithDeliveries", async (...args: Parameters<typeof create>) => {
				await Bun.sleep(10);

				return await create(...args);
			}),
		);

		const draining = notificationsService.drainPendingDeliveries(afterWindow());
		await notificationsService.stopNotificationDeliveries();
		await draining;

		const digests = (await storedNotifications()).filter((row) => row.type === "notification_digest");
		expect(digests).toHaveLength(1);
	});

	test("a digest whose write fails stays pending with its failure code and delivers on a later drain", async () => {
		await queueDigestEpisode("meta-failed", "Failed Show");
		const failure = new Error("notification table unavailable");
		const failing = stubMethod(notificationsRepository, "createWithDeliveries", () => Promise.reject(failure));
		stubs.push(failing);
		const windowEnd = afterWindow();

		await notificationsService.drainPendingDeliveries(windowEnd);

		expect((await storedNotifications()).filter((row) => row.type === "notification_digest")).toEqual([]);
		expect(
			(await selectNotificationDeliveries(db.client())).map((row) => [row.channel, row.status, row.attempt, row.lastErrorCode]),
		).toEqual([["digest", "pending", 1, "notifications.digest_failed"]]);

		failing.restore();
		await notificationsService.drainPendingDeliveries(new Date(windowEnd.getTime() + 31_000));

		const digests = (await storedNotifications()).filter((row) => row.type === "notification_digest");
		expect(digests).toMatchObject([{ userId: "user-1", profileId: "profile-1", data: { code: "notification.digest", count: 1 } }]);
	});
});

describe("reportChannelFailureToAdministrators", () => {
	test("logs a failed administrator report instead of rejecting, so the channel registry can run it detached", async () => {
		stubs.push(stubMethod(notificationsService, "createForAdministrators", () => Promise.reject(new Error("users unavailable"))));
		// The report is fire-and-forget: the warning is its only observable outcome.
		const warnings: unknown[][] = [];
		stubs.push(
			stubMethod(notificationsService.logger, "warn", (...args: unknown[]) => {
				warnings.push(args);
			}),
		);

		await reportChannelFailureToAdministrators({ pluginId: "plugin-report", channelId: "report-channel", message: "503 from endpoint" });

		expect(warnings).toEqual([
			[
				"Could not report a failing notification channel",
				expect.objectContaining({ pluginId: "plugin-report", channelId: "report-channel" }),
			],
		]);
	});
});
