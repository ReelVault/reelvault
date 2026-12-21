import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fmtMs, latencyCells, measureAsync, metric, printTable, suiteArgs, summarizeLatencies, task } from "benchkit";

import { serverConfig } from "@/config/server/server.config";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { clearRecommendationFeatureStats } from "@/repositories/users/discover/recommendation-census.reader";
import { RecommendationCensusStore, recommendationCensusStore } from "@/repositories/users/discover/recommendation-census.store";
import { discoverRefreshMetrics } from "@/services/users/discover/discover-refresh.metrics";
import { discoverSnapshotStore } from "@/services/users/discover/discover-snapshot.store";
import { buildDiscoverFullView, loadDiscoverGlobalData } from "@/services/users/discover/discover-view.builder";
import { discoverService } from "@/services/users/discover/discover.service";
import type { RecommendationFeatureStats } from "@/utils/recommendation/recommendation-feature.utils";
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
	const snapshotPut = await measureAsync(
		"snapshot put (full view)",
		async () => await discoverSnapshotStore.put(PROFILE_IDS[0], view, false),
		{
			warmup: 5,
			iterations: 30,
		},
	);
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
		["snapshot put (full view)", ...latencyCells(summarizeLatencies(snapshotPut.timesMs))],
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

/** Longest gap a 1 ms probe saw while `run` blocked the loop, plus RSS growth (the db-audit stall pattern). */
async function measureLoadStall(run: () => unknown): Promise<{ totalMs: number; stallMs: number; rssMb: number }> {
	Bun.gc(true);
	const rssAtStart = process.memoryUsage().rss;
	let probedAt = performance.now();
	let longestGapMs = 0;
	const probe = setInterval(() => {
		const now = performance.now();
		longestGapMs = Math.max(longestGapMs, now - probedAt - 1);
		probedAt = now;
	}, 1);
	const startedAt = performance.now();
	run();
	const totalMs = performance.now() - startedAt;
	await Bun.sleep(5);
	clearInterval(probe);

	return { totalMs, stallMs: longestGapMs, rssMb: Math.max(0, process.memoryUsage().rss - rssAtStart) / 1024 / 1024 };
}

type StallSample = Awaited<ReturnType<typeof measureLoadStall>>;

function stallCells(samples: StallSample[]): [string, string, string] {
	return [
		fmtMs(summarizeLatencies(samples.map((sample) => sample.totalMs)).p50Ms),
		fmtMs(summarizeLatencies(samples.map((sample) => sample.stallMs)).p50Ms),
		`${summarizeLatencies(samples.map((sample) => sample.rssMb)).p50Ms.toFixed(1)} MB`,
	];
}

function censusBenchId(index: number): string {
	return `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

/** A census at real-catalog size: the persisted JSON lands near the ~15 MB a large library writes. */
function syntheticCensusStats(): RecommendationFeatureStats {
	const documentFrequency = new Map<string, number>();
	for (let index = 0; index < 240_000; index++) {
		documentFrequency.set(`keyword\u0000${censusBenchId(index)}`, (index % 977) + 1);
	}
	const keywordConcentration = new Map<string, number>();
	for (let index = 0; index < 12_669; index++) {
		keywordConcentration.set(`keyword\u0000${censusBenchId(index)}`, ((index % 89) + 1) / 100);
	}

	return {
		totalTitles: 5102,
		documentFrequency,
		globalMeanRating: 6.75,
		keywordConcentration,
		roleWeights: new Map([
			["Director", 0.92],
			["Writer", 0.31],
			["Producer", 0.48],
		]),
	};
}

task("discover snapshots: census snapshot load stall (cold vs second load)", async () => {
	const directory = mkdtempSync(join(tmpdir(), "rv-census-load-"));
	const store = new RecommendationCensusStore({ directory: () => directory });

	try {
		await store.save(syntheticCensusStats(), Date.now());
		const fileBytes = statSync(join(directory, "recommendation-census.v1.json")).size;
		const probeLoad = new RecommendationCensusStore({ directory: () => directory }).load();
		if (probeLoad?.stats.documentFrequency.size !== 240_000 || probeLoad.stats.roleWeights?.get("Director") !== 0.92) {
			throw new Error("[discover-snapshots] synthetic census snapshot did not round-trip");
		}

		const coldSamples: StallSample[] = [];
		for (let index = 0; index < 5; index++) {
			const fresh = new RecommendationCensusStore({ directory: () => directory });
			coldSamples.push(await measureLoadStall(() => fresh.load()));
		}

		store.load();
		const secondSamples: StallSample[] = [];
		for (let index = 0; index < 5; index++) secondSamples.push(await measureLoadStall(() => store.load()));

		recommendationCensusStore.setDirectory(() => directory);
		recommendationCensusStore.load();
		const seedSamples: StallSample[] = [];
		for (let index = 0; index < 5; index++) {
			seedSamples.push(await measureLoadStall(() => recommendationCensusStore.load()?.stats.roleWeights));
		}

		const coldStallMs = summarizeLatencies(coldSamples.map((sample) => sample.stallMs)).p50Ms;
		const secondStallMs = summarizeLatencies(secondSamples.map((sample) => sample.stallMs)).p50Ms;
		const seedStallMs = summarizeLatencies(seedSamples.map((sample) => sample.stallMs)).p50Ms;
		printTable(
			`Census snapshot load (median of 5, ${fileBytes} bytes)`,
			["load", "total", "longest loop stall", "RSS growth"],
			[
				["cold load (fresh store)", ...stallCells(coldSamples)],
				["second load (same store)", ...stallCells(secondSamples)],
				["seed-path load (singleton role weights)", ...stallCells(seedSamples)],
			],
		);

		return {
			ok: true,
			data: {
				metrics: {
					"census file bytes": metric(fileBytes, false),
					"census cold load stall ms": metric(coldStallMs, false),
					"census second load stall ms": metric(secondStallMs, false),
					"census seed-path load stall ms": metric(seedStallMs, false),
				},
			},
		};
	} finally {
		recommendationCensusStore.setDirectory(() => serverConfig.paths.cache);
		rmSync(directory, { recursive: true, force: true });
	}
});
