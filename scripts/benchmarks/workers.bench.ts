import type { AddWorkerItemOptions } from "@reelvault/sdk/common";
import {
	bench,
	benchmarkAsync,
	fmtMs,
	type MicroBenchmarkResult,
	printMicroResults,
	printTable,
	suiteArgs,
	summarizeLatencies,
	task,
} from "benchkit";
import { sleep } from "bun";

import { systemResourcesService } from "@/config/system-resources.service";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { workerSchedulesRepository } from "@/repositories/workers/worker-schedules.repository";

export const meta = { description: "Worker job queue engine (bulk enqueue, dedupe, claimNextBatch transaction)" };

const WORKER_ID = "media-file-analysis";
/** Backlogs to probe the claim query at — the temp-sort/index tradeoff changes with size. */
const BACKLOG_SIZES = [0, 1_000, 10_000, 50_000];
/** claimNextBatch calls measured per backlog (stays under the running-count ceiling). */
const CLAIM_PROBES = 10;
/**
 * Claim probes must use a realistic worker concurrency: the repository sizes its
 * candidate query at `max(max, 20, concurrency * 2)`, so an inflated concurrency
 * would materialize a huge candidate set and fake an O(backlog) claim cost.
 */
const CLAIM_CONCURRENCY = 300;
/** Due pending rows for one worker — the audited catalog shape that made the DISTINCT poll walk the whole backlog. */
const FIND_PENDING_BACKLOG = 16_212;
/** Registered workers probed per poll (core plus plugin definitions on a real install). */
const FIND_PENDING_PROBE_WORKERS = 20;
/** Timing samples per findPending variant. */
const FIND_PENDING_PROBES = 30;

function enqueueInput(id: string, workerId = WORKER_ID) {
	return {
		id,
		workerId,
		data: JSON.stringify({ fileId: id }),
		priority: 0,
		maxAttempts: 3,
		backoffType: "exponential" as const,
		backoffDelayMs: 1000,
		runAt: new Date(),
	};
}

/** Seeds pending jobs with raw SQL so backlog setup is not part of the measured claim path. */
function seedBacklog(workerId: string, count: number, status: "pending" | "completed" = "pending"): void {
	const db = databaseFactory.sqlite;
	const insert = db.prepare(
		"INSERT INTO worker_jobs (id, worker_id, data, status, priority, attempts, max_attempts, run_at, completed_at, created_at, updated_at) VALUES (?, ?, '{}', ?, 0, 0, 3, ?, ?, ?, ?)",
	);
	// Drizzle's `timestamp` mode binds/reads epoch SECONDS, so raw seed values
	// must be seconds too — milliseconds put `run_at` ~50 000 years in the future
	// and nothing is ever claimable.
	const nowSec = Math.floor(Date.now() / 1000);
	// The spawned server's workers write to this same database. A deferred BEGIN
	// that reads and then writes fails with SQLITE_BUSY_SNAPSHOT after their
	// commit; BEGIN IMMEDIATE takes the write lock up front and the busy timeout
	// waits for it. A failed seed rolls back instead of leaving the transaction
	// open for the next task.
	db.run("PRAGMA busy_timeout = 5000");
	db.run("BEGIN IMMEDIATE");
	try {
		for (let index = 0; index < count; index++) {
			const completed = status === "completed";
			const completedAt = completed ? nowSec - index : null;
			const createdAt = completed ? nowSec - index : nowSec + index;
			insert.run(`${workerId}-job-${index}`, workerId, status, nowSec - index, completedAt, createdAt, nowSec + index);
		}

		db.run("COMMIT");
	} catch (error) {
		db.run("ROLLBACK");
		throw error;
	}
	// Production refreshes statistics after bulk writes (boot / scan / daily
	// maintenance); without them the claim query sorts the whole backlog.
	databaseFactory.analyze();
}

function clearBacklog(workerId: string): void {
	const db = databaseFactory.sqlite;
	db.run("PRAGMA busy_timeout = 5000");
	db.prepare("DELETE FROM worker_jobs WHERE worker_id = ?").run(workerId);
}

/** Handler-visible counters for the cross-worker fairness scenarios. */
interface FairnessProbeState {
	floodCompleted: number;
	floodBStarts: number[];
	blockedVictimStarts: number[];
	blockedStarted: number;
}

/** The slice of the real worker service the fairness scenarios drive. */
interface FairnessClient {
	addItem(workerId: string, data: unknown, options?: AddWorkerItemOptions): Promise<{ id: string }>;
	cancelItem(id: string): Promise<unknown>;
}

/**
 * Flood worker first, then its victim, then the blocked worker and its victim:
 * the registration order a registration-order claim would starve. Neither
 * victim id is a protected worker — rotation alone has to carry them.
 */
function createFairnessWorkers(state: FairnessProbeState) {
	return [
		{
			id: "bench-flood-a",
			concurrency: 2,
			timeoutMs: 30_000,
			attempts: 1,
			handler: async () => {
				await sleep(50);
				state.floodCompleted++;
			},
		},
		{
			id: "bench-flood-b",
			concurrency: 1,
			timeoutMs: 30_000,
			attempts: 1,
			handler: () => {
				state.floodBStarts.push(performance.now());

				return Promise.resolve();
			},
		},
		{
			id: "bench-blocked",
			concurrency: 2,
			timeoutMs: 30_000,
			attempts: 1,
			handler: () => {
				state.blockedStarted++;

				return Promise.resolve();
			},
		},
		{
			id: "bench-blocked-victim",
			concurrency: 1,
			timeoutMs: 30_000,
			attempts: 1,
			handler: () => {
				state.blockedVictimStarts.push(performance.now());

				return Promise.resolve();
			},
		},
	];
}

async function waitForCondition(condition: () => boolean, timeoutMs: number): Promise<boolean> {
	const deadline = performance.now() + timeoutMs;
	while (!condition() && performance.now() < deadline) await sleep(5);

	return condition();
}

/** Victim enqueue→handler-start per round while the flood worker ahead of it drains. */
async function measureFloodVictimWait(client: FairnessClient, state: FairnessProbeState) {
	const rounds = 8;
	const jobsPerRound = 32;
	const waitMs: number[] = [];
	const startedAt = performance.now();
	for (let round = 0; round < rounds; round++) {
		await Promise.all(Array.from({ length: jobsPerRound }, (_, index) => client.addItem("bench-flood-a", { round, index })));
		const victimEnqueuedAt = performance.now();
		const startsBefore = state.floodBStarts.length;
		await client.addItem("bench-flood-b", { round });
		const victimStarted = await waitForCondition(() => state.floodBStarts.length > startsBefore, 15_000);
		waitMs.push(victimStarted ? (state.floodBStarts[startsBefore] ?? victimEnqueuedAt) - victimEnqueuedAt : 15_000);
		const drainedTarget = (round + 1) * jobsPerRound;
		await waitForCondition(() => state.floodCompleted >= drainedTarget, 15_000);
	}

	return { rounds, jobsPerRound, waitMs, wallMs: performance.now() - startedAt };
}

/**
 * Seeds a not-yet-due parent and due dependents blocked on it, bypassing the
 * enqueue operation machinery (parent and dependents would land in different
 * operations, which the intake validation refuses). Epoch seconds, like
 * `seedBacklog` — the timestamp columns bind seconds through Drizzle.
 */
function seedBlockedJobs(parentId: string, blockedIds: readonly string[]): void {
	const db = databaseFactory.sqlite;
	const nowSec = Math.floor(Date.now() / 1000);
	const insert = db.prepare(
		"INSERT INTO worker_jobs (id, worker_id, data, status, priority, attempts, max_attempts, run_at, completed_at, created_at, updated_at, depends_on_job_id) VALUES (?, ?, '{}', 'pending', 0, 0, 3, ?, NULL, ?, ?, ?)",
	);
	db.run("PRAGMA busy_timeout = 5000");
	db.run("BEGIN IMMEDIATE");
	try {
		insert.run(parentId, "bench-noop", nowSec + 3_600, nowSec, nowSec, null);
		for (const [index, blockedId] of blockedIds.entries()) {
			insert.run(blockedId, "bench-blocked", nowSec - 10, nowSec + index, nowSec + index, parentId);
		}

		db.run("COMMIT");
	} catch (error) {
		db.run("ROLLBACK");
		throw error;
	}
}

/** Victim enqueue→handler-start per round while the blocked worker ahead of it claims nothing. */
async function measureBlockedVictimWait(client: FairnessClient, state: FairnessProbeState) {
	const rounds = 5;
	const capMs = 1_200;
	const waitMs: number[] = [];
	let timeouts = 0;
	for (let round = 0; round < rounds; round++) {
		const parentId = crypto.randomUUID();
		const blockedIds = Array.from({ length: 4 }, () => crypto.randomUUID());
		seedBlockedJobs(parentId, blockedIds);
		const victimEnqueuedAt = performance.now();
		const startsBefore = state.blockedVictimStarts.length;
		const victimItem = await client.addItem("bench-blocked-victim", { round });
		const victimStarted = await waitForCondition(() => state.blockedVictimStarts.length > startsBefore, capMs);
		if (victimStarted) {
			waitMs.push((state.blockedVictimStarts[startsBefore] ?? victimEnqueuedAt) - victimEnqueuedAt);
		} else {
			timeouts++;
			waitMs.push(capMs);
			await client.cancelItem(victimItem.id);
		}
		await Promise.all(blockedIds.map((id) => client.cancelItem(id)));
		await client.cancelItem(parentId);
	}

	return { rounds, capMs, waitMs, timeouts, blockedStarted: state.blockedStarted };
}

/**
 * Cross-worker fairness at pool=2 (the Pi-class shape): a flood worker ahead
 * of its victim in registration order must not monopolize both slots round
 * after round, and a worker whose candidates are all parent-blocked must not
 * burn the budget those slots represent. Victim waits are censored at the
 * cap, so a starved victim reports the cap instead of hanging the suite.
 */
async function measureFairnessScenarios(client: FairnessClient, state: FairnessProbeState): Promise<void> {
	const originalPoolMax = systemResourcesService.getWorkerPoolMaxConcurrent.bind(systemResourcesService);
	systemResourcesService.getWorkerPoolMaxConcurrent = () => 2;
	try {
		const flood = await measureFloodVictimWait(client, state);
		const floodStats = summarizeLatencies(flood.waitMs);
		printTable(
			"Runtime loop — flood victim time-to-start (pool=2, flood worker first, 50 ms jobs)",
			["rounds", "p50", "p95", "max", "flood throughput"],
			[
				[
					String(floodStats.count),
					fmtMs(floodStats.p50Ms),
					fmtMs(floodStats.p95Ms),
					fmtMs(floodStats.maxMs),
					`${((flood.rounds * flood.jobsPerRound) / (flood.wallMs / 1000)).toFixed(1)} jobs/s`,
				],
			],
		);

		const blocked = await measureBlockedVictimWait(client, state);
		const blockedStats = summarizeLatencies(blocked.waitMs);
		printTable(
			"Runtime loop — blocked-candidate victim time-to-start (pool=2, blocked worker first)",
			["rounds", "p50", "p95", "max", "did not start within cap", "blocked jobs started"],
			[
				[
					String(blockedStats.count),
					fmtMs(blockedStats.p50Ms),
					fmtMs(blockedStats.p95Ms),
					fmtMs(blockedStats.maxMs),
					`${blocked.timeouts}/${blocked.rounds} (cap ${blocked.capMs} ms)`,
					String(blocked.blockedStarted),
				],
			],
		);
	} finally {
		systemResourcesService.getWorkerPoolMaxConcurrent = originalPoolMax;
	}
}

/** Measures claimNextBatch latency while a backlog of `backlog` pending jobs exists. */
async function measureClaimAtBacklog(workerId: string, backlog: number, maxPerCall: number): Promise<MicroBenchmarkResult> {
	if (backlog > 0) seedBacklog(workerId, backlog);

	const claim = () =>
		workerJobRepository.claimNextBatch(
			{
				workerId,
				runnerId: `runner-${workerId}`,
				concurrency: CLAIM_CONCURRENCY,
				timeoutMs: 30_000,
				now: new Date(Date.now() + 60_000),
			},
			maxPerCall,
		);
	// Warm up statement compilation/JIT before timing.
	for (let index = 0; index < 3; index++) await claim();

	const timesMs: number[] = [];
	for (let call = 0; call < CLAIM_PROBES; call++) {
		const startedAt = performance.now();
		await claim();
		timesMs.push(performance.now() - startedAt);
	}

	clearBacklog(workerId);

	return { name: `claimNextBatch backlog=${backlog}`, timesMs };
}

const args = suiteArgs();

// The database is migrated here (not in a private factory) so the repository
// singletons read it; `benchmark.ts` points ROOT_DIR at a fresh temp dir.
console.log(`[workers] migrating isolated benchmark database (${process.env.DB_FILE_NAME ?? "reelvault.sqlite"})...`);
databaseFactory.migrate();
databaseFactory.analyze();

console.log(`[workers] running worker repository benchmarks (${args.iterations} iterations)...`);

// The scheduler used to rewrite a null deadline for every trigger-less
// worker on every tick. This measures the write that is no longer issued.
const scheduleWorkerIds = Array.from({ length: 12 }, (_, index) => `bench-sched-${index}`);
bench(
	"Scheduler null-deadline write (12 trigger-less workers)",
	async () => {
		await workerSchedulesRepository.setNextRunAtMany(scheduleWorkerIds.map((workerId) => ({ workerId, nextRunAt: null })));
	},
	{ warmup: 5, iterations: Math.min(args.iterations, 50) },
);

bench(
	"Worker bulk enqueue (50 jobs/batch)",
	async () => {
		const batch = Array.from({ length: 50 }, () => enqueueInput(crypto.randomUUID()));

		return await workerJobRepository.enqueueMany(batch);
	},
	{ iterations: Math.min(args.iterations, 50) },
);
bench(
	"Worker dedupe lookup (findActiveByWorkerAndDedupeKeys)",
	async () => {
		const sampleKeys = Array.from({ length: 20 }, () => `dedupe-${crypto.randomUUID()}`);

		return await workerJobRepository.findActiveByWorkerAndDedupeKeys(WORKER_ID, sampleKeys);
	},
	{ iterations: args.iterations },
);
bench(
	"Worker batch claim (claimNextBatch 10 jobs)",
	async () => {
		return await workerJobRepository.claimNextBatch(
			{
				workerId: WORKER_ID,
				runnerId: "benchmark-runner",
				concurrency: 100,
				timeoutMs: 30_000,
				now: new Date(Date.now() + 60_000),
			},
			10,
		);
	},
	{ iterations: Math.min(args.iterations, 50) },
);
bench(
	"Worker list items (status + worker filter)",
	async () => {
		return await workerJobRepository.listItems({ limit: 50, offset: 0, workerId: WORKER_ID, status: "running" });
	},
	{ iterations: args.iterations },
);

// ─── Enqueue batch sizes ────────────────────────────────────────────────
task("workers: enqueue cost by batch size", async () => {
	console.log("\n[workers] enqueue cost by batch size...");
	const enqueueSizes = [1, 10, 100, 1000];
	const enqueueResults: MicroBenchmarkResult[] = [];
	for (const size of enqueueSizes) {
		enqueueResults.push(
			await benchmarkAsync(
				`enqueueMany batch=${size}`,
				async () => {
					const batch = Array.from({ length: size }, () => enqueueInput(crypto.randomUUID(), `batch-${size}`));

					return await workerJobRepository.enqueueMany(batch);
				},
				{ iterations: size >= 100 ? 10 : args.iterations },
			),
		);
	}

	// A/B: the repository already inserts one multi-row statement per chunk; the
	// per-row path is the naive alternative this replaced.
	enqueueResults.push(
		await benchmarkAsync(
			"A/B enqueueMany batch=100 (multi-row)",
			async () => {
				const batch = Array.from({ length: 100 }, () => enqueueInput(crypto.randomUUID(), "ab-multi"));

				return await workerJobRepository.enqueueMany(batch);
			},
			{ iterations: 10 },
		),
	);
	enqueueResults.push(
		await benchmarkAsync(
			"A/B enqueue per-row (100 calls)",
			async () => {
				for (let index = 0; index < 100; index++) {
					await workerJobRepository.enqueueMany([enqueueInput(crypto.randomUUID(), "ab-single")]);
				}
			},
			{ iterations: 10 },
		),
	);
	printMicroResults(enqueueResults);
});

// ─── Claim cost vs backlog ──────────────────────────────────────────────
task("workers: claim cost vs backlog", async () => {
	console.log("\n[workers] claimNextBatch cost vs pending backlog...");
	const claimResults: MicroBenchmarkResult[] = [];
	for (const backlog of BACKLOG_SIZES) {
		claimResults.push(await measureClaimAtBacklog(`backlog-${backlog}`, backlog, 10));
	}

	printTable(
		"claimNextBatch latency by backlog (10 jobs/claim)",
		["backlog", "p50", "p95", "p99", "max"],
		claimResults.map((result) => {
			const stats = summarizeLatencies(result.timesMs);

			return [
				result.name.replace("claimNextBatch backlog=", ""),
				fmtMs(stats.p50Ms),
				fmtMs(stats.p95Ms),
				fmtMs(stats.p99Ms),
				fmtMs(stats.maxMs),
			];
		}),
	);
});

// ─── findPendingWorkerIds vs backlog ────────────────────────────────────
task("workers: findPendingWorkerIds vs backlog", async () => {
	console.log("\n[workers] findPendingWorkerIds cost vs pending backlog...");
	const backlogWorker = "find-pending-backlog";
	const probeWorkerIds = Array.from({ length: FIND_PENDING_PROBE_WORKERS }, (_, index) =>
		index === 7 ? backlogWorker : `find-pending-probe-${index}`,
	);
	seedBacklog(backlogWorker, FIND_PENDING_BACKLOG);
	const now = new Date();
	const expected = [backlogWorker];

	try {
		const nowSec = Math.floor(now.getTime() / 1000);
		const plans: Array<{ label: string; sql: string; params: Array<string | number> }> = [
			{
				label: "DISTINCT",
				sql: "EXPLAIN QUERY PLAN SELECT DISTINCT worker_id FROM worker_jobs WHERE status = 'pending' AND run_at <= ?",
				params: [nowSec],
			},
			{
				label: "probe (claim order)",
				sql: "EXPLAIN QUERY PLAN SELECT worker_id FROM worker_jobs WHERE worker_id = ? AND status = 'pending' AND run_at <= ? ORDER BY priority, run_at, created_at LIMIT 1",
				params: [backlogWorker, nowSec],
			},
		];
		for (const plan of plans) {
			const rows = databaseFactory.sqlite.prepare<{ detail: string }, Array<string | number>>(plan.sql).all(...plan.params);
			console.log(`  plan ${plan.label}: ${rows.map((row) => row.detail).join(" | ")}`);
		}

		const variants: Array<{ name: string; run: () => Promise<string[]>; discovery: boolean }> = [
			{ name: "DISTINCT discovery (findPendingWorkerIds)", discovery: true, run: () => workerJobRepository.findPendingWorkerIds(now) },
			{
				name: "probe registered workers (findPendingWorkerIdsAmong)",
				discovery: false,
				run: () => workerJobRepository.findPendingWorkerIdsAmong(probeWorkerIds, now),
			},
		];
		const results: MicroBenchmarkResult[] = [];
		let allMatch = true;
		for (const variant of variants) {
			const found = await variant.run();
			// Probes only see their registered list; discovery may also see workers seeded by earlier benches.
			const matches = variant.discovery
				? found.includes(backlogWorker)
				: found.length === expected.length && found.every((id, index) => id === expected[index]);
			if (!matches) allMatch = false;
			console.log(`  ${variant.name}: found=${found.length} match=${matches}`);
			results.push(await benchmarkAsync(variant.name, variant.run, { warmup: 3, iterations: FIND_PENDING_PROBES }));
		}

		printMicroResults(results);

		return { ok: allMatch, data: { backlog: FIND_PENDING_BACKLOG, probeWorkers: FIND_PENDING_PROBE_WORKERS, allMatch } };
	} finally {
		clearBacklog(backlogWorker);
	}
});

// ─── Concurrent runners ─────────────────────────────────────────────────
task("workers: claim contention (4 runners)", async () => {
	console.log("\n[workers] concurrent claim contention (4 runners)...");
	const contentionWorker = "contention";
	seedBacklog(contentionWorker, 5_000);
	const runners = 4;
	const startedAt = performance.now();
	const claimedPerRunner = await Promise.all(
		Array.from({ length: runners }, (_, runnerIndex) =>
			workerJobRepository.claimNextBatch(
				{
					workerId: contentionWorker,
					runnerId: `runner-${runnerIndex}`,
					concurrency: 10_000,
					timeoutMs: 30_000,
					now: new Date(Date.now() + 60_000),
				},
				50,
			),
		),
	);
	const contentionMs = performance.now() - startedAt;
	const totalClaimed = claimedPerRunner.reduce((total, claimed) => total + claimed.length, 0);
	clearBacklog(contentionWorker);
	const noDuplicates = new Set(claimedPerRunner.flat().map((job) => job.id)).size === totalClaimed;
	console.log(`  ${runners} runners claimed ${totalClaimed} jobs in ${fmtMs(contentionMs)} (no duplicate ids: ${noDuplicates})`);

	return { ok: noDuplicates, data: { runners, totalClaimed, noDuplicates } };
});

// ─── Retention purge ────────────────────────────────────────────────────
task("workers: retention purge", async () => {
	console.log("\n[workers] retention purge (completed jobs)...");
	const purgeWorker = "purge";
	seedBacklog(purgeWorker, 5_000, "completed");
	const purgeResult = await benchmarkAsync(
		"purgeTerminalJobs (completed, cutoff now)",
		async () => await workerJobRepository.purgeTerminalJobs({ status: "completed", cutoffDate: new Date() }),
		{ warmup: 0, iterations: 5 },
	);
	clearBacklog(purgeWorker);
	printMicroResults([purgeResult]);
});

// ─── Runtime loop — runs the REAL worker runtime (pool + polling + registry +
// watchdog) over a no-op handler: enqueue → claim → execute → complete, plus
// single-job end-to-end latency. Started last because polling keeps running
// afterwards.
task("workers: runtime loop (bench-noop)", async () => {
	const { workerService } = await import("@/workers/worker.service");

	const BATCH = 100;
	const LATENCY_ROUNDS = 20;
	let completedCount = 0;
	const definition = {
		id: "bench-noop",
		concurrency: 2,
		timeoutMs: 30_000,
		attempts: 1,
		handler: () => {
			completedCount++;

			return Promise.resolve();
		},
	};

	const fairnessState: FairnessProbeState = { floodCompleted: 0, floodBStarts: [], blockedVictimStarts: [], blockedStarted: 0 };

	await workerService.initialize([definition, ...createFairnessWorkers(fairnessState)]);

	// ─── Batch throughput: enqueue BATCH jobs, wait for all completions ───
	const batchStartedAt = performance.now();
	await Promise.all(Array.from({ length: BATCH }, (_, index) => workerService.addItem("bench-noop", { round: index })));
	const enqueueMs = performance.now() - batchStartedAt;
	let done = 0;
	for (let waitedMs = 0; done < BATCH && waitedMs < 30_000; waitedMs += 10) {
		await sleep(10);
		done = completedCount;
	}

	const batchWallMs = performance.now() - batchStartedAt;

	printTable(
		`Runtime loop — batch of ${BATCH} no-op jobs (concurrency 2)`,
		["enqueue wall", "jobs/s end-to-end", "completed"],
		[[`${enqueueMs.toFixed(1)}ms`, (BATCH / (batchWallMs / 1000)).toFixed(1), String(completedCount)]],
	);

	// ─── Single-job end-to-end latency ───
	const latencies: number[] = [];
	for (let round = 0; round < LATENCY_ROUNDS; round++) {
		const before = completedCount;
		const startedAt = performance.now();
		await workerService.addItem("bench-noop", { round });
		let doneNow = completedCount;
		for (let waitedMs = 0; doneNow === before && waitedMs < 10_000; waitedMs += 5) {
			await sleep(5);
			doneNow = completedCount;
		}

		latencies.push(performance.now() - startedAt);
	}

	const stats = summarizeLatencies(latencies);
	printTable(
		"Runtime loop — single job enqueue→completion",
		["rounds", "p50", "p95", "max"],
		[[String(stats.count), fmtMs(stats.p50Ms), fmtMs(stats.p95Ms), fmtMs(stats.maxMs)]],
	);

	// ─── Cross-worker fairness (pool=2) and blocked-candidate budget burn ───
	await measureFairnessScenarios(workerService, fairnessState);

	await workerService.shutdown();
});
