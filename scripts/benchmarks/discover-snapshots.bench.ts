import { latencyCells, measureAsync, printTable, suiteArgs, summarizeLatencies, task } from "benchkit";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { clearRecommendationFeatureStats } from "@/repositories/users/discover/recommendation-census.reader";
import { discoverService } from "@/services/users/discover/discover.service";
import { discoverRefreshMetrics } from "@/services/users/discover/discover-refresh.metrics";
import { discoverSnapshotStore } from "@/services/users/discover/discover-snapshot.store";
import { buildDiscoverFullView, loadDiscoverGlobalData } from "@/services/users/discover/discover-view.builder";
import { refreshDiscoverSnapshots } from "@/workers/definitions/users/discover-recommendations-refresh.worker";
import { seedCatalog } from "./lib/seed.utils";

export const meta = {
	description:
		"Discover snapshot build vs cached serve on a seeded multi-profile catalog (cold recommendation build, yielding worker build, snapshot read)",
};

const args = suiteArgs();
const PROFILE_IDS = ["profile-1", "profile-2", "profile-3"] as const;
const EXTRA_PROFILES = PROFILE_IDS.slice(1);

async function noopEnqueue(): Promise<void> {
	await Promise.resolve();
	// The worker is invoked directly in this suite.
}

task("discover snapshots: build once, serve many", async () => {
	databaseFactory.migrate();
	const client = databaseFactory.getClient();
	seedCatalog(databaseFactory.sqlite, {
		rows: args.rows,
		// A wide people/crew set makes the feature census do real work, like a large library.
		people: 3000,
		profile: { id: PROFILE_IDS[0] },
		history: { profileId: PROFILE_IDS[0], everyNth: 20, duration: 1200 },
		repositoryExtras: true,
	});
	const now = new Date();
	await client.insert(schema.users).values(
		EXTRA_PROFILES.map((_, index) => ({
			id: `user-${index + 2}`,
			name: `Viewer ${index + 2}`,
			email: `viewer${index + 2}@bench.test`,
			emailVerified: true,
			createdAt: now,
			updatedAt: now,
		})),
	);
	await client.insert(schema.profiles).values(
		EXTRA_PROFILES.map((id, index) => ({
			id,
			userId: `user-${index + 2}`,
			name: `Profile ${index + 2}`,
			createdAt: now,
			updatedAt: now,
		})),
	);
	await client.insert(schema.userRatings).values(
		EXTRA_PROFILES.map((id) => ({
			id: `rating-${id}`,
			profileId: id,
			metadataId: "meta-0000002",
			rating: 1,
			createdAt: now,
			updatedAt: now,
		})),
	);
	discoverService.setRefreshEnqueuer(noopEnqueue);
	discoverService.clearCache();
	discoverRefreshMetrics.reset();
	clearRecommendationFeatureStats();

	const globals = await loadDiscoverGlobalData();
	const coldBuild = await measureAsync("cold full build (sync)", async () => await buildDiscoverFullView(PROFILE_IDS[0], globals), {
		warmup: 0,
		iterations: 3,
	});
	const yieldedBuild = await measureAsync(
		"yielding worker build",
		async () => await buildDiscoverFullView(PROFILE_IDS[0], globals, { background: true }),
		{ warmup: 0, iterations: 3 },
	);
	const view = await buildDiscoverFullView(PROFILE_IDS[0], globals);
	await discoverSnapshotStore.put(PROFILE_IDS[0], view, false);
	const snapshotRead = await measureAsync("snapshot read + slice", async () => await discoverSnapshotStore.get(PROFILE_IDS[0]), {
		warmup: 5,
		iterations: Math.max(20, args.iterations),
	});
	discoverService.clearCache(PROFILE_IDS[0]);
	discoverSnapshotStore.markStale(PROFILE_IDS[0]);
	const staleRead = await measureAsync(
		"stale read (SWR, no build)",
		async () => await discoverService.getDiscoverViewWithMeta({ limit: 10 }, PROFILE_IDS[0]),
		{ warmup: 5, iterations: Math.max(20, args.iterations) },
	);
	const workerRun = await refreshDiscoverSnapshots();
	const workerMetrics = discoverRefreshMetrics.snapshot();

	const rows = [
		["cold full build", ...latencyCells(summarizeLatencies(coldBuild.timesMs))],
		["yielding worker build", ...latencyCells(summarizeLatencies(yieldedBuild.timesMs))],
		["snapshot read", ...latencyCells(summarizeLatencies(snapshotRead.timesMs))],
		["stale read (SWR)", ...latencyCells(summarizeLatencies(staleRead.timesMs))],
	] as Array<[string, string, string, string, string]>;
	printTable(
		`Discover snapshots (${args.rows} catalog rows, ${PROFILE_IDS.length} profiles)`,
		["operation", "p50", "p95", "p99", "max"],
		rows,
	);
	console.log(
		`[discover-snapshots] worker: ${workerRun.profilesRefreshed} refreshed in ${workerRun.durationMs} ms; last run ${workerMetrics.lastDurationMs ?? 0} ms`,
	);

	return { ok: true, data: { coldBuildMs: coldBuild.timesMs, yieldedBuildMs: yieldedBuild.timesMs, staleReadMs: staleRead.timesMs } };
});
