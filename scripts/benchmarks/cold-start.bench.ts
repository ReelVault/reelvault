import { join } from "node:path";

import { bench, fmtMs, metric, percentile, printTable, suiteArgs, summarizeLatencies, task, waitForHealth } from "benchkit";
import { spawn } from "bun";

import { type ManagedServer, repoRoot, serverEnv, startBenchmarkServer } from "./lib/server.launcher";

/**
 * Cold-start suite. Two views of startup cost:
 *  - provision+boot: migrate → seed → spawn → health → admin login, the full
 *    fixture lifecycle (baseline-tracked, catches seed/migration regressions);
 *  - boot-only: spawn → health against an ALREADY seeded database — the number
 *    a restarting user actually pays (warm DB, so OS caches settle).
 */

const BOOT_TIMEOUT_MS = 60_000;
/** Boots per arm in the JIT-policy A/B below; boot times are noisy, so fewer samples cannot separate signal from drift. */
const JIT_AB_ITERATIONS = 10;
const JIT_POLICY_SCALE = 8;
/** Env var the preload reads; the control arm sets it empty so a bench-process override cannot leak into it. */
const JIT_POLICY_ENV = "REELVAULT_BENCH_JIT_POLICY";
/** First requests measured after health, before the boot child is killed. */
const FIRST_REQUEST_COUNT = 100;
/** Linux reports /proc stat times in USER_HZ ticks; USER_HZ is always 100 on Linux. */
const USER_HZ = 100;
/** Fields after the parenthesized comm in /proc stat are whitespace-separated. */
const STAT_FIELDS_PATTERN = /\s+/;
const DEFAULT_COLD_START_ROWS = [1_000, 10_000];

/**
 * Env-gated preload for the policy arm: with `REELVAULT_BENCH_JIT_POLICY` unset or below 1 it is a no-op in both
 * arms, so the arms differ only by the policy. It never resets — it is the upper bound of the boot effect and
 * the forgotten-reset canary; the shipped reset lives in `src/index.ts`.
 */
const JIT_POLICY_PRELOAD_SOURCE = [
	`const scale = Number(process.env.${JIT_POLICY_ENV});`,
	"if (Number.isFinite(scale) && scale >= 1) Bun.unsafe.setJITPolicy(scale);",
].join("\n");

interface BootMeasurement {
	/** Spawn → health, in milliseconds. */
	healthMs: number;
	/** Child user CPU (utime, field 14 of /proc/<pid>/stat) at health, in jiffies. */
	userJiffies: number;
	/** Latencies of the first requests after health, endpoint-routed through auth and the catalog read. */
	firstRequestTimesMs: number[];
}
/** Per-process base away from the shared 18472 default, so a leftover from a crashed run can't poison health checks. */
const PORT_BASE = 18600 + (process.pid % 300);

/** Sizes are env-overridable because seeding 100k rows in-process is minutes, not seconds. */
function coldStartRows(): number[] {
	const raw = process.env.COLD_START_ROWS;
	if (!raw) return DEFAULT_COLD_START_ROWS;

	const parsed = raw
		.split(",")
		.map((part) => Number.parseInt(part.trim(), 10))
		.filter((value) => Number.isInteger(value) && value > 0);

	return parsed.length > 0 ? parsed : DEFAULT_COLD_START_ROWS;
}

/** Reads the child's user CPU (utime) from /proc at the moment it is called; Linux-only, like the bench's taskset use. */
async function readUserJiffies(pid: number): Promise<number> {
	const stat = await Bun.file(`/proc/${pid}/stat`).text();
	const close = stat.lastIndexOf(")");
	// Fields after the parenthesized comm: state is field 3, so utime (field 14) is index 11.
	const utime = Number(
		stat
			.slice(close + 1)
			.trim()
			.split(STAT_FIELDS_PATTERN)[11],
	);
	if (close === -1 || !Number.isFinite(utime)) throw new Error(`could not read user CPU jiffies for pid ${pid}`);

	return utime;
}

/** Times the first authenticated catalog reads after health, sequentially over one reused connection. */
async function measureFirstRequests(managed: ManagedServer, port: number): Promise<number[]> {
	const times: number[] = [];
	for (let index = 0; index < FIRST_REQUEST_COUNT; index++) {
		const startedAt = performance.now();
		const response = await fetch(`http://127.0.0.1:${port}/v1/metadata?page=1&limit=5`, {
			headers: { cookie: managed.cookie, "x-profile-id": managed.adminProfileId },
		});
		if (!response.ok) throw new Error(`first-request probe failed: HTTP ${response.status} ${await response.text()}`);
		await response.text();
		times.push(performance.now() - startedAt);
	}

	return times;
}

/**
 * Spawns a second server process against the SAME seeded data dir and times spawn → health, the child's
 * user CPU at health, and its first requests after health. Both arms spawn through the same preload file;
 * only the policy arm passes a scale the preload acts on.
 */
async function bootOnce(managed: ManagedServer, port: number, preloadPath: string, jitScale?: number): Promise<BootMeasurement> {
	const startedAt = performance.now();
	const env = serverEnv(port, managed.rootDir);
	env[JIT_POLICY_ENV] = jitScale === undefined ? "" : String(jitScale);
	const child = spawn(["bun", "run", "--preload", preloadPath, "src/index.ts"], {
		cwd: repoRoot,
		env,
		stdout: "pipe",
		stderr: "pipe",
	});
	try {
		// awaits: sequential — user CPU and first requests are read only once the child reports healthy
		// /ready, not /v1/health: the full probe answers 503 while any subsystem (e.g. disk) is merely degraded,
		// which would hide an otherwise booted server; /ready is the harness probe the launcher itself waits on.
		await waitForHealth(`http://127.0.0.1:${port}/v1/health/ready`, { timeoutMs: BOOT_TIMEOUT_MS, pollMs: 50 });
		const healthMs = performance.now() - startedAt;
		const userJiffies = await readUserJiffies(child.pid);
		const firstRequestTimesMs = await measureFirstRequests(managed, port);

		return { healthMs, userJiffies, firstRequestTimesMs };
	} catch (error) {
		child.kill();
		// The child's own output is the only window into a failed boot — surface it.
		const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
		console.error(`[cold-start] boot on :${port} failed — stdout:\n${out.slice(-2000)}\nstderr:\n${err.slice(-2000)}`);
		throw error;
	} finally {
		child.kill();
		await child.exited;
	}
}

/** Per-arm boot and first-request summaries for the A/B table. */
function summarizeArm(measurements: readonly BootMeasurement[]): {
	health: ReturnType<typeof summarizeLatencies>;
	userJiffiesP50: number;
	firstP50: ReturnType<typeof summarizeLatencies>;
} {
	return {
		health: summarizeLatencies(measurements.map((measurement) => measurement.healthMs)),
		userJiffiesP50: percentile(
			measurements.map((measurement) => measurement.userJiffies),
			50,
		),
		firstP50: summarizeLatencies(measurements.map((measurement) => summarizeLatencies(measurement.firstRequestTimesMs).p50Ms)),
	};
}

export const meta = { description: "Cold start (provision+boot lifecycle, boot-only restart against seeded DB)" };

/** Registers both cold-start units for one row count (factory keeps closures out of the loop). */
function registerColdStartUnits(size: number, nextPort: () => number, keepServer: boolean): void {
	bench(
		`cold provision+boot @ ${size} rows`,
		async () => {
			const managed = await startBenchmarkServer({ seedRows: size, workerCount: 1, port: nextPort() });
			await managed.stop();
		},
		// Provisioning is minutes per boot: two samples stay a diagnostic, so the
		// unit is kept out of the baseline instead of always reporting "noisy".
		{ iterations: 2, baseline: false },
	);

	task(`cold-start: boot-only @ ${size} rows`, async () => {
		const port = nextPort();
		const managed = await startBenchmarkServer({ seedRows: size, workerCount: 1, port });
		try {
			const preloadPath = join(managed.rootDir, "jit-policy.preload.ts");
			await Bun.write(preloadPath, JIT_POLICY_PRELOAD_SOURCE);
			// The boots below start a second server on the same data directory: the
			// managed one must release the instance lock first. Its cookie and profile
			// id stay valid because the session lives in the database, not the process.
			await managed.stopServerOnly();

			// One throwaway boot settles page-cache/disk effects so the measured
			// boots reflect steady-state restarts, not the first-touch cost.
			await bootOnce(managed, nextPort(), preloadPath);

			// Interleaved A/B with rotating order: drift (load, thermals, page cache)
			// hits both arms alike, so a remaining gap is the policy, not the hour.
			const control: BootMeasurement[] = [];
			const policy: BootMeasurement[] = [];
			for (let round = 0; round < JIT_AB_ITERATIONS; round++) {
				if (round % 2 === 0) {
					control.push(await bootOnce(managed, nextPort(), preloadPath));
					policy.push(await bootOnce(managed, nextPort(), preloadPath, JIT_POLICY_SCALE));
				} else {
					policy.push(await bootOnce(managed, nextPort(), preloadPath, JIT_POLICY_SCALE));
					control.push(await bootOnce(managed, nextPort(), preloadPath));
				}
			}

			const controlStats = summarizeArm(control);
			const policyStats = summarizeArm(policy);
			const userCpuMs = (jiffies: number): string => fmtMs((jiffies / USER_HZ) * 1000);
			printTable(
				`Cold boot-only JIT A/B (spawn → health, warm DB) @ ${size} rows`,
				["arm", "boots", "health p50", "health p95", "user jiffies p50", "user CPU p50", "first-100 p50", "first-100 p95"],
				[
					[
						"control (preload, no policy)",
						String(controlStats.health.count),
						fmtMs(controlStats.health.p50Ms),
						fmtMs(controlStats.health.p95Ms),
						String(Math.round(controlStats.userJiffiesP50)),
						userCpuMs(controlStats.userJiffiesP50),
						fmtMs(controlStats.firstP50.p50Ms),
						fmtMs(controlStats.firstP50.p95Ms),
					],
					[
						`policy ${JIT_POLICY_SCALE}, no reset (preload)`,
						String(policyStats.health.count),
						fmtMs(policyStats.health.p50Ms),
						fmtMs(policyStats.health.p95Ms),
						String(Math.round(policyStats.userJiffiesP50)),
						userCpuMs(policyStats.userJiffiesP50),
						fmtMs(policyStats.firstP50.p50Ms),
						fmtMs(policyStats.firstP50.p95Ms),
					],
				],
			);

			// Raw samples stay in the log: with 10 boots per arm the p50 gap is only trustworthy
			// against the spread, and /proc jiffies quantize user CPU to 10 ms steps.
			const raw = (measurements: readonly BootMeasurement[]): string =>
				`healthMs=[${measurements.map((measurement) => measurement.healthMs.toFixed(1)).join(",")}] userJiffies=[${measurements.map((measurement) => measurement.userJiffies).join(",")}]`;
			console.log(`[cold-start] control ${raw(control)}`);
			console.log(`[cold-start] policy ${JIT_POLICY_SCALE} ${raw(policy)}`);

			return {
				ok: true,
				data: {
					metrics: {
						"boot health p50 ms (control)": metric(controlStats.health.p50Ms, false),
						[`boot health p50 ms (policy ${JIT_POLICY_SCALE})`]: metric(policyStats.health.p50Ms, false),
						"boot user cpu ms p50 (control)": metric((controlStats.userJiffiesP50 / USER_HZ) * 1000, false),
						[`boot user cpu ms p50 (policy ${JIT_POLICY_SCALE})`]: metric((policyStats.userJiffiesP50 / USER_HZ) * 1000, false),
						"first-100 p50 ms (control)": metric(controlStats.firstP50.p50Ms, false),
						[`first-100 p50 ms (policy ${JIT_POLICY_SCALE})`]: metric(policyStats.firstP50.p50Ms, false),
					},
				},
			};
		} finally {
			if (!keepServer) await managed.stop();
		}
	});
}

const args = suiteArgs();

// The runner's probe invocation is NOT awaited (it only sniffs sync/async),
// so it races the first measured call — every invocation takes the next
// unused port, making concurrent fixtures independent by construction.
let portCursor = PORT_BASE;
const nextPort = (): number => portCursor++;

for (const size of coldStartRows()) {
	registerColdStartUnits(size, nextPort, args.keepServer);
}
