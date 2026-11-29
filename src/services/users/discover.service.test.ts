import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverConfig } from "@/config/server/server.config";
import { DAY } from "@/config/server/server.constants";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { clearRecommendationFeatureStats } from "@/repositories/discover-recommendations.reader";
import { refreshDiscoverSnapshots } from "@/workers/definitions/users/discover-recommendations-refresh.worker";
import { insertMovieMediaFile, insertSeriesEpisode } from "../../../tests/helpers/media.fixture";
import {
	insertGenres,
	insertProfiles,
	insertUserRatings,
	insertUsers,
	insertWatchedHistory,
	updateMetadataPopularity,
} from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { invalidateProfileCaches } from "./cache-invalidation.cache";
import { discoverService } from "./discover.service";
import { discoverRefreshMetrics } from "./discover-refresh.metrics";
import { discoverSnapshotStore } from "./discover-snapshot.store";

const db = useTestDatabase();
let cacheDir = "";
let enqueueCalls = 0;

async function countedEnqueue(): Promise<void> {
	await Promise.resolve();
	enqueueCalls++;
}

/** Builds snapshots the way the scheduled worker does, then asserts against the served view. */
async function warmSnapshots(): Promise<void> {
	await refreshDiscoverSnapshots();
}

async function seedAccounts(): Promise<void> {
	await insertUsers(db.client(), [
		{ id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true },
		{ id: "user-2", name: "Other", email: "other@example.com", emailVerified: true },
	]);
	await insertProfiles(db.client(), [
		{ id: "profile-1", userId: "user-1", name: "Viewer" },
		{ id: "profile-2", userId: "user-2", name: "Other" },
	]);
}

/** Adds a movie with the given popularity and returns its media file id. */
async function seedMovie(metadataId: string, popularity: number): Promise<string> {
	const client = db.client();
	const mediaFileId = await insertMovieMediaFile(client, `/media/${metadataId}.mkv`, metadataId);
	await updateMetadataPopularity(client, metadataId, popularity);

	return mediaFileId;
}

/** Records `times` watches of a media file by another profile, inside the trending window. */
async function watch(mediaFileId: string, times: number): Promise<void> {
	const now = new Date();
	for (let i = 0; i < times; i++) {
		await insertWatchedHistory(db.client(), {
			id: crypto.randomUUID(),
			mediaFileId,
			profileId: "profile-2",
			durationWatched: 120,
			isFullWatch: false,
			watchedAt: new Date(now.getTime() - i * DAY),
			createdAt: now,
			updatedAt: now,
		});
	}
}

async function rate(profileId: string, metadataId: string, rating: number): Promise<void> {
	const now = new Date();
	await insertUserRatings(db.client(), { id: crypto.randomUUID(), profileId, metadataId, rating, createdAt: now, updatedAt: now });
}

/** A provider genre, so the title has a feature row the recommendation pipeline can vectorize. */
async function linkGenre(metadataId: string, name: string): Promise<void> {
	const client = db.client();
	await insertGenres(client, { id: `genre-${name}`, stableKey: `genre-${name}`, name });
	await client.insert(schema.metadataGenres).values({ metadataId, genreId: `genre-${name}` });
}

beforeEach(async () => {
	cacheDir = mkdtempSync(join(tmpdir(), "rv-discover-cache-"));
	discoverSnapshotStore.setDirectory(() => cacheDir);
	enqueueCalls = 0;
	discoverService.setRefreshEnqueuer(countedEnqueue);
	discoverRefreshMetrics.reset();
	discoverService.clearCache();
	clearRecommendationFeatureStats();
	await seedAccounts();
});

afterEach(() => {
	systemSettingsStore.clearRuntimeValues();
	discoverSnapshotStore.setDirectory(() => serverConfig.paths.cache);
	discoverService.setRefreshEnqueuer(undefined);
	rmSync(cacheDir, { recursive: true, force: true });
});

describe("DiscoverService", () => {
	test("throws UnauthorizedError when profileId is missing", async () => {
		await expect(discoverService.getDiscoverView({ limit: 10 }, undefined)).rejects.toMatchObject({
			category: "unauthorized",
			code: "auth.profile_required",
		});
	});

	test("keeps a disliked title out of recommendations and out of trending built from watches", async () => {
		const hated = await seedMovie("meta-hated", 100);
		const liked = await seedMovie("meta-liked", 50);
		await linkGenre("meta-liked", "Drama");
		await watch(hated, 1);
		await watch(liked, 1);
		await rate("profile-1", "meta-hated", 0);

		await warmSnapshots();
		const result = await discoverService.getDiscoverView({ limit: 10 }, "profile-1");

		expect(result.recommendations.map((item) => item.id)).toEqual(["meta-liked"]);
		expect(result.trending.map((item) => item.id)).toEqual(["meta-liked"]);
		expect(result.recommendedMovies?.map((item) => item.id)).toEqual(["meta-liked"]);
		expect(result.recommendedShows).toEqual([]);
		expect(result.recommendationReasons).toEqual([{ metadataId: "meta-liked", kind: "popular" }]);
	});

	test("keeps a reason for every title the sliced movie, show and combined rows serve", async () => {
		await seedMovie("meta-a", 90);
		await rate("profile-1", "meta-a", 1);
		await seedMovie("meta-b", 80);
		const show = await insertSeriesEpisode(db.client(), null);
		await linkGenre("meta-a", "Drama");
		await linkGenre("meta-b", "Comedy");
		await linkGenre(show.metadataId, "Crime");

		await warmSnapshots();
		const result = await discoverService.getDiscoverView({ limit: 1 }, "profile-1");
		const served = [...result.recommendations, ...(result.recommendedMovies ?? []), ...(result.recommendedShows ?? [])];
		const reasonIds = new Set(result.recommendationReasons?.map((reason) => reason.metadataId));

		expect(result.recommendedMovies).toHaveLength(1);
		expect(result.recommendedShows?.map((item) => item.id)).toEqual([show.metadataId]);
		expect(served.every((item) => reasonIds.has(item.id))).toBe(true);
		expect(reasonIds.size).toBe(new Set(served.map((item) => item.id)).size);
	});

	test("a requested limit of one returns one recently added movie", async () => {
		await seedMovie("meta-a", 10);
		await seedMovie("meta-b", 20);

		await warmSnapshots();
		const result = await discoverService.getDiscoverView({ limit: 1 }, "profile-1");

		expect(result.recentlyAddedMovies).toHaveLength(1);
		expect(result.recentlyAddedShows).toHaveLength(0);
	});

	test("ranks a title with more plays above a more popular title with fewer plays", async () => {
		const hot = await seedMovie("meta-hot", 10);
		const popular = await seedMovie("meta-popular", 100);
		await watch(hot, 3);
		await watch(popular, 1);

		await warmSnapshots();
		const result = await discoverService.getDiscoverView({ limit: 10 }, "profile-1");

		expect(result.trending.map((item) => item.id)).toEqual(["meta-hot", "meta-popular"]);
	});
});

describe("DiscoverService snapshot serving", () => {
	test("serves a cheap stale fallback and one queued build on a hard miss", async () => {
		await seedMovie("meta-a", 50);
		await rate("profile-1", "meta-a", 1);

		const result = await discoverService.getDiscoverViewWithMeta({ limit: 10 }, "profile-1");

		expect(result.stale).toBe(true);
		expect(result.view.recommendations).toEqual([]);
		expect(result.view.recentlyAddedMovies.map((item) => item.id)).toEqual(["meta-a"]);
		expect(enqueueCalls).toBe(1);
		expect((await discoverSnapshotStore.get("profile-1"))?.stale).toBe(true);
	});

	test("serves repeated stale reads without a second enqueue in the same burst", async () => {
		await seedMovie("meta-a", 50);
		await rate("profile-1", "meta-a", 1);
		await warmSnapshots();

		discoverService.clearCache("profile-1");
		discoverService.markStale("profile-1");
		const first = await discoverService.getDiscoverViewWithMeta({ limit: 10 }, "profile-1");
		const second = await discoverService.getDiscoverViewWithMeta({ limit: 10 }, "profile-1");

		expect(first.stale).toBe(true);
		expect(second.stale).toBe(true);
		expect(enqueueCalls).toBe(1);
	});

	test("a profile write marks its snapshot stale and one rebuild clears it", async () => {
		await seedMovie("meta-a", 50);
		await rate("profile-1", "meta-a", 1);
		await warmSnapshots();
		const before = await discoverSnapshotStore.get("profile-1");

		invalidateProfileCaches("profile-1");
		const staleRead = await discoverService.getDiscoverViewWithMeta({ limit: 10 }, "profile-1");
		await refreshDiscoverSnapshots();
		const after = await discoverSnapshotStore.get("profile-1");

		expect(before?.stale).toBe(false);
		expect(staleRead.stale).toBe(true);
		expect(enqueueCalls).toBe(1);
		expect(after?.stale).toBe(false);
		expect(after?.generatedAt).not.toBe(before?.generatedAt);
	});

	test("keeps snapshots isolated between profiles", async () => {
		await seedMovie("meta-good", 80);
		await seedMovie("meta-bad", 90);
		await linkGenre("meta-good", "Drama");
		await linkGenre("meta-bad", "Comedy");
		await rate("profile-1", "meta-bad", 0);
		await rate("profile-2", "meta-good", 0);
		await warmSnapshots();

		const first = await discoverService.getDiscoverView({ limit: 10 }, "profile-1");
		const second = await discoverService.getDiscoverView({ limit: 10 }, "profile-2");

		expect(first.recommendations.map((item) => item.id)).toEqual(["meta-good"]);
		expect(second.recommendations.map((item) => item.id)).toEqual(["meta-bad"]);
	});

	test("a zero refresh interval disables both stale enqueues and the fallback build", async () => {
		systemSettingsStore.setRuntimeValue("discover.recommendationRefreshHours", 0);
		await seedMovie("meta-a", 50);

		await discoverService.getDiscoverView({ limit: 10 }, "profile-1");

		expect(enqueueCalls).toBe(0);
	});
});

describe("DiscoverService projections", () => {
	test("keeps the default body's section order byte-stable", async () => {
		await seedMovie("meta-a", 50);
		await warmSnapshots();

		const view = await discoverService.getDiscoverView({ limit: 10 }, "profile-1");

		expect(Object.keys(view)).toEqual([
			"recentlyAddedMovies",
			"recentlyAddedShows",
			"recommendations",
			"recommendedMovies",
			"recommendedShows",
			"recommendationReasons",
			"trending",
		]);
	});

	test("returns only the requested sections in canonical order", async () => {
		await seedMovie("meta-a", 50);
		await warmSnapshots();

		const view = await discoverService.getDiscoverView({ limit: 10, sections: ["trending", "recentlyAddedMovies"] }, "profile-1");

		expect(Object.keys(view)).toEqual(["recentlyAddedMovies", "recommendationReasons", "trending"]);
		expect(view.recentlyAddedMovies.map((item) => item.id)).toEqual(["meta-a"]);
		expect(Object.keys(view.recentlyAddedMovies[0] ?? {}).includes("title")).toBe(true);
		expect(view.trending.map((item) => item.id)).toEqual(["meta-a"]);
		expect(view.recommendations).toBeUndefined();
	});

	async function seedRecommendableMovie(): Promise<void> {
		const likedFile = await seedMovie("meta-liked", 80);
		const seedFile = await seedMovie("meta-seed", 30);
		await linkGenre("meta-liked", "Drama");
		await linkGenre("meta-seed", "Comedy");
		await watch(likedFile, 1);
		await watch(seedFile, 1);
		await rate("profile-1", "meta-seed", 0);
	}

	test("projects every section when fields is supplied without sections", async () => {
		await seedRecommendableMovie();
		await warmSnapshots();

		const view = await discoverService.getDiscoverView({ limit: 10, fields: "id,title" }, "profile-1");

		const sections = [
			view.recentlyAddedMovies,
			view.recentlyAddedShows,
			view.recommendations,
			view.recommendedMovies ?? [],
			view.recommendedShows ?? [],
			view.trending,
		];
		expect(sections.every((rows) => rows.every((row) => Object.keys(row).join(",") === "id,title"))).toBe(true);
		expect(view.recentlyAddedMovies.map((row) => row.id).toSorted()).toEqual(["meta-liked", "meta-seed"]);
	});

	test("projects every served item while leaving recommendation reasons intact", async () => {
		await seedRecommendableMovie();
		await warmSnapshots();

		const view = await discoverService.getDiscoverView({ limit: 10, sections: ["recommendations"], fields: "id,title" }, "profile-1");

		expect(Object.keys(view.recommendations[0] ?? {})).toEqual(["id", "title"]);
		expect(view.recommendations[0]?.id).toBe("meta-liked");
		expect(view.recommendations[0]?.title).toBe("meta-liked");
		expect((view.recommendationReasons ?? []).map((reason) => reason.metadataId)).toEqual(["meta-liked"]);
		expect(Object.keys(view.recommendationReasons?.[0] ?? {})).toContain("kind");
	});

	test("drops reasons when no served section carries their titles", async () => {
		await seedRecommendableMovie();
		await warmSnapshots();

		const view = await discoverService.getDiscoverView({ limit: 10, sections: ["recommendedShows"] }, "profile-1");

		expect(view.recommendedShows).toEqual([]);
		expect(view.recommendationReasons).toEqual([]);
	});

	test("a projected read does not strip fields from the cached snapshot", async () => {
		await seedRecommendableMovie();
		await warmSnapshots();
		await discoverService.getDiscoverView({ limit: 10, sections: ["recommendations"], fields: "id" }, "profile-1");

		const full = await discoverService.getDiscoverView({ limit: 10, sections: ["recommendations"] }, "profile-1");

		expect(full.recommendations[0]).toMatchObject({ id: "meta-liked", title: "meta-liked", type: "movie" });
	});
});
