import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { systemSettingsStore } from "@/config/system-settings.store";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { profilePreferencesRepository } from "@/repositories/profile-preferences.repository";
import { getCachedResponseBody, responseCacheKey, setCachedResponseBody } from "@/utils/response-body.cache";
import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../tests/helpers/method-stub.helper";
import {
	insertMetadata,
	insertNotifications,
	insertProfiles,
	insertUsers,
	insertWatchlist,
	selectNotifications,
} from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { notificationCoalescer } from "./notification-coalescer.service";
import { notificationsService, reportChannelFailureToAdministrators } from "./notifications.service";

const db = useTestDatabase();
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

describe("notificationsService read-state flips", () => {
	test("markRead throws access_denied for a notification that is not the caller's", async () => {
		await insertNotifications(db.client(), { id: "n1", userId: "admin-1", type: "system", title: "Private", data: {} });

		await expect(notificationsService.markRead("n1", "user-1")).rejects.toMatchObject({ code: "notification.access_denied" });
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
		// A watchlist entry makes the profile a recipient without needing a media file.
		await insertWatchlist(db.client(), { profileId: "profile-1", metadataId: "meta-episode" });
		const key = responseCacheKey({ pathWithQuery: "/v1/notifications", cookie: "c", profileId: "profile-1", auth: "", apiKey: "" });
		setCachedResponseBody(key, { etag: "e", body: "[]", expiresAt: Date.now() + 60_000, encoded: new Map() });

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
		await insertWatchlist(db.client(), { profileId: "profile-1", metadataId: "meta-bulk" });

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
		await insertWatchlist(db.client(), { profileId: "profile-1", metadataId: "meta-repeat" });
		const episode = { metadataId: "meta-repeat", showTitle: "Repeat Show", seasonNumber: 2, episodeNumber: 4 };

		await notificationsService.notifyNewEpisode(episode);
		await notificationsService.notifyNewEpisode(episode);

		expect(await storedNotifications()).toEqual([
			expect.objectContaining({ type: "new_episode", data: expect.objectContaining({ seasonNumber: 2, episodeNumber: 4 }) }),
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

	test("a failing recipient does not stop the others and its error is rethrown", async () => {
		const quota = new Error("quota");
		const realCreate = notificationsService.create.bind(notificationsService);
		// Forces the first recipient's write to fail; every other write goes through the real create.
		stubs.push(
			stubMethod(notificationsService, "create", (...args: Parameters<typeof realCreate>) => {
				if (args[0].userId === "admin-1") return Promise.reject(quota);

				return realCreate(...args);
			}),
		);

		await expect(notificationsService.createForAdministrators({ type: "bug-report", title: "Subtitles drift" })).rejects.toBe(quota);
		expect((await storedNotifications()).map((row) => row.userId)).toEqual(["admin-2"]);
	});
});

describe("notificationsService new episode delivery", () => {
	test("a new episode reaches a watchlisting profile as a live notification event", async () => {
		// An earlier test mutes new_episode for this profile; this one needs it unmuted.
		await profilePreferencesRepository.applyUpdate({ profileId: "profile-1", body: { mutedNotificationTypes: "" } });
		await insertMovieMediaFile(db.client(), "/media/Show (2020)/episode.mkv", "meta-1");
		await insertWatchlist(db.client(), { profileId: "profile-1", metadataId: "meta-1" });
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
