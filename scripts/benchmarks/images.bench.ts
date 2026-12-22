import { copyFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	benchmarkAsync,
	fmtMs,
	httpScenarioMetrics,
	type HttpScenarioResult,
	printHttpResults,
	printMicroResults,
	printTable,
	runRequestScenario,
	suiteArgs,
	summarizeLatencies,
	task,
} from "benchkit";

import { removeTree } from "@/utils/filesystem/directory.utils";

import { adminHeaders } from "./lib/identity.utils";
import { suiteServerFixture } from "./lib/server.fixture";

/**
 * Image pipeline suite beyond the single ?w=342 GET in http.ts:
 *  - the width matrix clients actually use,
 *  - LRU churn — cycling far more distinct widths than the variant cache can
 *    hold, exposing eviction behavior,
 *  - thundering-herd dedup — N parallel first-time requests for the same
 *    variant must collapse to one Sharp encode (in-flight dedup).
 */

export const meta = { description: "Image pipeline (width matrix, variant-cache LRU churn, thundering-herd dedup)" };

const args = suiteArgs();

const serverFixture = suiteServerFixture(args);

// Local sidecar artwork is copied to a temp source before Sharp reads it.
// Characterise routing the bytes through JS versus a kernel copy.
task("images: local artwork copy", async () => {
	const directory = await mkdtemp(join(tmpdir(), "reelvault-image-copy-"));
	try {
		const source = join(directory, "source.jpg");
		await writeFile(source, Buffer.alloc(20 * 1024 * 1024, 1));

		const results = [
			await benchmarkAsync(
				"readFile + writeFile (20 MB)",
				async () => {
					await writeFile(join(directory, "via-buffer.jpg"), await readFile(source));
				},
				{ warmup: 2, iterations: 10 },
			),
			await benchmarkAsync(
				"copyFile (20 MB)",
				async () => {
					await copyFile(source, join(directory, "via-copy.jpg"));
				},
				{ warmup: 2, iterations: 10 },
			),
		];
		printMicroResults(results, "Local artwork staging (20 MB file)");
	} finally {
		await removeTree(directory);
	}

	return { ok: true };
});

task("images: cache eviction sweep (steady state must not stat)", async () => {
	const { ImageCacheEviction } = await import("@/modules/images/cache/image-cache.eviction");
	const cacheDir = "/images/.cache";
	const maxEntries = 5_000;
	const entries = new Map<string, { mtimeMs: number }>();
	let statCalls = 0;
	const eviction = new ImageCacheEviction({
		listDirectory: () => Promise.resolve([...entries.keys()].map((path) => path.slice(cacheDir.length + 1))),
		getStats: (path) => {
			statCalls++;
			return Promise.resolve(entries.get(path) ?? null);
		},
		deleteFile: (path) => {
			entries.delete(path);
			return Promise.resolve(true);
		},
		getIoConcurrency: () => 4,
	});

	for (let i = 0; i < maxEntries + 1_000; i++) entries.set(`${cacheDir}/entry-${i}.webp`, { mtimeMs: i + 1 });
	// First sweep reconciles pre-existing files.
	for (let writes = 0; writes < 500; writes++) await eviction.evictIfDue(cacheDir);
	const reconcileStats = statCalls;

	statCalls = 0;
	for (let writes = 0; writes < 500; writes++) {
		eviction.recordWrite(cacheDir, `new-${writes}.webp`);
		entries.set(`${cacheDir}/new-${writes}.webp`, { mtimeMs: 1_000_000 + writes });
		await eviction.evictIfDue(cacheDir);
	}

	printTable(
		"Image cache eviction sweep",
		["cache entries", "reconcile getStats", "steady getStats"],
		[[String(maxEntries), String(reconcileStats), String(statCalls)]],
	);

	return { ok: statCalls === 0 && entries.size === maxEntries };
});

task("images: pipeline", async () => {
	const managed = await serverFixture();
	const imageUrl = (width: number): string => `${managed.baseUrl}/v1/images/${managed.benchmarkImageId}?w=${width}`;

	const results: HttpScenarioResult[] = [];
	const concurrency = args.concurrency[0] ?? 10;
	console.log(`\n[images] concurrency ${concurrency} (warmup ${args.warmupMs}ms, measure ${args.durationMs}ms)`);

	// Width matrix — every request stays on one width so the variant cache serves it warm.
	const widths = [342, 780, 1280, 1920];
	for (const width of widths) {
		const result = await runRequestScenario({
			name: `GET /v1/images/:id?w=${width} (warm variant)`,
			concurrency,
			warmupMs: args.warmupMs,
			durationMs: args.durationMs,
			requestFor: () => new Request(imageUrl(width), { headers: adminHeaders(managed, "10.85.0.1", false) }),
		});
		results.push(result);
		console.log(`  w=${width}: ${result.requestsPerSecond.toFixed(0)} req/s, p95 ${result.stats.p95Ms.toFixed(1)}ms`);
	}

	// LRU churn — far more distinct widths than the variant cache holds. The width
	// advances per request (not per worker), so the cache sees 4000 distinct keys
	// and actually evicts instead of measuring ten warm variants.
	const churnResult = await runRequestScenario({
		name: "GET /v1/images/:id?w=200..4200 (LRU churn, all misses)",
		concurrency,
		warmupMs: args.warmupMs,
		durationMs: args.durationMs,
		requestFor: (workerIndex, requestIndex) =>
			new Request(imageUrl(200 + ((workerIndex * 997 + requestIndex) % 4000)), { headers: adminHeaders(managed, "10.85.0.1", false) }),
	});
	results.push(churnResult);
	console.log(`  churn: ${churnResult.requestsPerSecond.toFixed(0)} req/s, p95 ${churnResult.stats.p95Ms.toFixed(1)}ms`);

	// Thundering herd — 50 parallel first-time requests for the SAME new
	// variant; in-flight dedup should collapse them to one encode, so the
	// batch wall time must sit near a single cold encode, not 50×.
	const herdBatches = 5;
	const herdWalls: number[] = [];
	let herdBatch = 0;
	while (herdBatch < herdBatches) {
		const width = 5000 + herdBatch;
		herdBatch++;
		const batchStartedAt = performance.now();
		const responses = await Promise.all(
			Array.from({ length: 50 }, () => fetch(imageUrl(width), { headers: adminHeaders(managed, "10.85.0.1", false) })),
		);
		await Promise.all(responses.map((response) => response.arrayBuffer()));
		herdWalls.push(performance.now() - batchStartedAt);
	}

	const herdStats = summarizeLatencies(herdWalls);
	printTable(
		"Thundering herd (50 parallel first-time requests, same variant)",
		["batches", "batch wall p50", "p95"],
		[[String(herdBatches), fmtMs(herdStats.p50Ms), fmtMs(herdStats.p95Ms)]],
	);

	printHttpResults(results);

	return { ok: true, data: { metrics: httpScenarioMetrics(results) } };
});
