import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { clearRecommendationFeatureStats } from "@/repositories/discover-recommendations.reader";
import { discoverService } from "@/services/users/discover/discover.service";
import { discoverRefreshMetrics } from "@/services/users/discover/discover-refresh.metrics";
import { discoverSnapshotStore } from "@/services/users/discover/discover-snapshot.store";
import { insertMovieMediaFile, insertSeriesEpisode } from "../../../../tests/helpers/media.fixture";
import { insertGenres, insertProfiles, insertUserRatings, insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { DISCOVER_REFRESH_WORKER_ID, discoverRefreshTriggers, refreshDiscoverSnapshots } from "./discover-recommendations-refresh.worker";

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

	test("default triggers start at boot and repeat on the configured interval", () => {
		const triggers = discoverRefreshTriggers();

		expect(triggers).toMatchObject([
			{ id: "discover-refresh-startup", type: "startup" },
			{ id: "discover-refresh-interval", type: "interval", intervalMinutes: 720 },
		]);
		expect(DISCOVER_REFRESH_WORKER_ID).toBe("discover-recommendations-refresh");
	});
});
