import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { clearRecommendationFeatureStats } from "@/repositories/users/discover/recommendation-census.reader";
import { discoverRefreshMetrics } from "@/services/users/discover/discover-refresh.metrics";
import { discoverSnapshotStore } from "@/services/users/discover/discover-snapshot.store";
import { discoverService } from "@/services/users/discover/discover.service";

import { insertMovieMediaFile, insertSeriesEpisode } from "../../../../tests/helpers/media.fixture";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { insertGenres, insertProfiles, insertUserRatings, insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { refreshDiscoverSnapshots } from "./discover-recommendations-refresh.worker";

const db = useTestDatabase();
let directory = "";

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "rv-discover-worker-"));
	discoverSnapshotStore.setDirectory(() => directory);
	discoverService.clearCache();
	discoverRefreshMetrics.reset();
	clearRecommendationFeatureStats();
	systemSettingsStore.clearRuntimeValues();

	const client = db.client();
	await insertUsers(client, [
		{ id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true },
		{ id: "user-2", name: "Other", email: "other@example.com", emailVerified: true },
	]);
	await insertProfiles(client, [
		{ id: "profile-1", userId: "user-1", name: "Viewer" },
		{ id: "profile-2", userId: "user-2", name: "Other" },
	]);
	await insertGenres(client, { id: "genre-drama", stableKey: "genre-drama", name: "Drama" });
	await insertMovieMediaFile(client, "/media/meta-a.mkv", "meta-a");
	await insertSeriesEpisode(client, null);
	const now = new Date();
	await insertUserRatings(client, {
		id: "rating-1",
		profileId: "profile-1",
		metadataId: "meta-a",
		rating: 1,
		createdAt: now,
		updatedAt: now,
	});
	await insertUserRatings(client, {
		id: "rating-2",
		profileId: "profile-2",
		metadataId: "meta-a",
		rating: 1,
		createdAt: now,
		updatedAt: now,
	});
});

afterEach(() => {
	systemSettingsStore.clearRuntimeValues();
	discoverSnapshotStore.setDirectory(() => serverConfig.paths.cache);
	rmSync(directory, { recursive: true, force: true });
});

describe("discover-recommendations-refresh worker", () => {
	test("refreshes every active profile and records the run metrics", async () => {
		const result = await refreshDiscoverSnapshots();

		expect(result).toMatchObject({ profilesRefreshed: 2, profilesFailed: 0, disabled: false });
		expect(discoverRefreshMetrics.snapshot()).toMatchObject({ lastRefreshed: 2, lastFailed: 0, totalRefreshes: 1 });
		expect((await discoverSnapshotStore.get("profile-1"))?.stale).toBe(false);
		expect((await discoverSnapshotStore.get("profile-2"))?.stale).toBe(false);
	});

	test("a zero refresh interval disables the worker without touching snapshots", async () => {
		systemSettingsStore.setRuntimeValue("discover.recommendationRefreshHours", 0);

		const result = await refreshDiscoverSnapshots();

		expect(result).toMatchObject({ disabled: true, profilesRefreshed: 0 });
		expect(readdirSync(directory)).toHaveLength(0);
	});

	test("prunes snapshots of profiles without activity", async () => {
		await refreshDiscoverSnapshots();
		const view = (await discoverSnapshotStore.get("profile-1"))?.view;
		if (!view) throw new Error("Expected the first profile snapshot to exist");
		await discoverSnapshotStore.put("deleted-profile", view);

		const result = await refreshDiscoverSnapshots();

		expect(result.profilesRefreshed).toBe(0);
		expect(readdirSync(directory)).toHaveLength(2);
	});
});

describe("discover refresh due selection", () => {
	test("a refresh with only fresh snapshots on disk builds nothing", async () => {
		await refreshDiscoverSnapshots();
		discoverSnapshotStore.clearMemory();

		const result = await refreshDiscoverSnapshots();

		expect(result.profilesRefreshed).toBe(0);
		expect(result.profilesFailed).toBe(0);
		expect((await discoverSnapshotStore.get("profile-1"))?.stale).toBe(false);
		expect((await discoverSnapshotStore.get("profile-2"))?.stale).toBe(false);
	});

	test("a refresh with one dirty snapshot rebuilds only that profile", async () => {
		await refreshDiscoverSnapshots();
		const view = (await discoverSnapshotStore.get("profile-1"))?.view;
		if (!view) throw new Error("Expected the first profile snapshot to exist");

		const freshAt = Date.now() - 60_000;
		const dirtyAt = freshAt - 1_000;
		await discoverSnapshotStore.put("profile-1", view, false, freshAt);
		await discoverSnapshotStore.put("profile-2", view, true, dirtyAt);
		discoverSnapshotStore.clearMemory();

		const result = await refreshDiscoverSnapshots();

		expect(result.profilesRefreshed).toBe(1);
		expect(result.profilesFailed).toBe(0);
		discoverSnapshotStore.clearMemory();
		const fresh = await discoverSnapshotStore.get("profile-1");
		const rebuilt = await discoverSnapshotStore.get("profile-2");
		expect(fresh?.generatedAt).toBe(freshAt);
		expect(fresh?.stale).toBe(false);
		expect(rebuilt?.generatedAt).not.toBe(dirtyAt);
		expect(rebuilt?.stale).toBe(false);
	});

	test("a refresh with no discover activity builds nothing and writes no snapshots", async () => {
		db.sqlite().run("DELETE FROM user_ratings");

		const result = await refreshDiscoverSnapshots();

		expect(result.profilesRefreshed).toBe(0);
		expect(result.profilesFailed).toBe(0);
		expect(result.disabled).toBe(false);
		expect(readdirSync(directory)).toHaveLength(0);
	});
});

describe("discover refresh probe failure and scale", () => {
	test("a snapshot probe failure aborts the refresh before any profile is built", async () => {
		const failure = new Error("snapshot probe failed");
		const realGet = discoverSnapshotStore.get.bind(discoverSnapshotStore);
		const stub = stubMethod(discoverSnapshotStore, "get", (profileId: string) =>
			profileId === "profile-2" ? Promise.reject(failure) : realGet(profileId),
		);

		try {
			await expect(refreshDiscoverSnapshots()).rejects.toBe(failure);
		} finally {
			stub.restore();
		}

		expect(readdirSync(directory)).toHaveLength(0);
		expect(await discoverSnapshotStore.get("profile-1")).toBeNull();
	});

	test("a refresh builds missing snapshots for twelve active profiles", async () => {
		const client = db.client();
		const extraIds = Array.from({ length: 10 }, (_, index) => `profile-${index + 3}`);
		await insertUsers(
			client,
			extraIds.map((id) => ({
				id: `user-${id.slice("profile-".length)}`,
				name: id,
				email: `${id}@example.com`,
				emailVerified: true,
			})),
		);
		await insertProfiles(
			client,
			extraIds.map((id) => ({ id, userId: `user-${id.slice("profile-".length)}`, name: id })),
		);
		await insertUserRatings(
			client,
			extraIds.map((id, index) => ({
				id: `rating-${index + 3}`,
				profileId: id,
				metadataId: "meta-a",
				rating: 1,
				createdAt: new Date(),
				updatedAt: new Date(),
			})),
		);

		const result = await refreshDiscoverSnapshots();

		expect(result.profilesRefreshed).toBe(12);
		expect(result.profilesFailed).toBe(0);
		expect(readdirSync(directory)).toHaveLength(12);
		expect((await discoverSnapshotStore.get("profile-12"))?.stale).toBe(false);
	});
});
