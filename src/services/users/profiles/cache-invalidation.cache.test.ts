import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { invalidateReadCaches } from "@/services/catalog/metadata/records/read-caches.utils";
import { discoverSnapshotStore } from "@/services/users/discover/discover-snapshot.store";
import type { DiscoverView } from "@/services/users/discover/discover-snapshot.types";
import { discoverService } from "@/services/users/discover/discover.service";

import { invalidateProfileCaches, ProfileScopedCache } from "./cache-invalidation.cache";

const emptyView: DiscoverView = {
	recentlyAddedMovies: [],
	recentlyAddedShows: [],
	recommendations: [],
	recommendedMovies: [],
	recommendedShows: [],
	recommendationReasons: [],
	trending: [],
};
let directory = "";

async function noopEnqueue(): Promise<void> {
	await Promise.resolve();
	// This file asserts dirty flags, not queue behaviour.
}

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "rv-invalidation-"));
	// A catalog write in an earlier file marks every profile stale; this file asserts per-profile flags only.
	discoverSnapshotStore.clearMemory();
	discoverSnapshotStore.setDirectory(() => directory);
	discoverService.setRefreshEnqueuer(noopEnqueue);
});

afterEach(() => {
	discoverSnapshotStore.setDirectory(() => serverConfig.paths.cache);
	discoverService.setRefreshEnqueuer(undefined);
	rmSync(directory, { recursive: true, force: true });
});

describe("ProfileScopedCache", () => {
	test("clearing one profile drops its cached entries and leaves other profiles' entries cached", async () => {
		const cache = new ProfileScopedCache<string>({ ttlMs: 60_000, maxSize: 2, name: "profile-scoped-cache-test" });

		await cache.getOrSet("profile-1:a", async () => "a");
		await cache.getOrSet("profile-1:b", async () => "b");
		// Evicts profile-1:a, the least recently used entry.
		await cache.getOrSet("profile-2:c", async () => "c");

		cache.clearProfile("profile-1");

		expect(await cache.getOrSet("profile-1:b", async () => "b-reloaded")).toBe("b-reloaded");
		expect(await cache.getOrSet("profile-2:c", async () => "c-reloaded")).toBe("c");
	});
});

describe("Discover snapshot invalidation", () => {
	test("a profile write dirties only that profile's snapshot", async () => {
		await discoverSnapshotStore.put("profile-1", emptyView, false);
		await discoverSnapshotStore.put("profile-2", emptyView, false);

		invalidateProfileCaches("profile-1");

		expect((await discoverSnapshotStore.get("profile-1"))?.stale).toBe(true);
		expect((await discoverSnapshotStore.get("profile-2"))?.stale).toBe(false);
	});

	test("a catalog write dirties every profile's snapshot", async () => {
		await discoverSnapshotStore.put("profile-1", emptyView, false);
		await discoverSnapshotStore.put("profile-2", emptyView, false);

		invalidateReadCaches();

		expect((await discoverSnapshotStore.get("profile-1"))?.stale).toBe(true);
		expect((await discoverSnapshotStore.get("profile-2"))?.stale).toBe(true);
	});
});
