import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";

import { systemSettingsStore } from "@/config/system-settings.store";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";
import { metadataRefreshCoordinator } from "@/services/catalog/metadata/refresh/metadata-refresh.coordinator";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../tests/helpers/wait.helper";
import { createMockWorkerRuntime, restoreWorkerRuntime } from "../../../tests/helpers/worker-runtime.helper";
import { WorkerWatchdogService } from "./worker-watchdog.service";
import { setWorkerRuntime } from "./worker.runtime";

// Orphan recovery runs against the migrated test database.
useTestDatabase();

const WORKER_ID = "watchdog-test";
const HOUR_MS = 60 * 60 * 1000;

const activeJobIds: string[] = [];
let runningJobs = 0;

function installRuntime(getActiveJobIds: () => string[] = () => [...activeJobIds]): void {
	setWorkerRuntime(
		createMockWorkerRuntime({
			pool: {
				get totalRunningCount() {
					return runningJobs;
				},
				getActiveJobIds,
			},
		}),
	);
}

/**
 * Seeds one running job per id, each claimed by a runner whose lease ended an hour ago —
 * the state a crashed runner leaves behind. Jobs have attempts left, so recovery requeues them.
 */
async function seedOrphanedJobs(ids: string[]): Promise<void> {
	for (const id of ids) {
		await workerJobRepository.enqueue({
			id,
			workerId: WORKER_ID,
			data: "{}",
			priority: 0,
			maxAttempts: 3,
			backoffType: "fixed",
			backoffDelayMs: 1_000,
			runAt: new Date(0),
		});
	}

	await workerJobRepository.claimNextBatch(
		{ workerId: WORKER_ID, runnerId: "dead-runner", concurrency: ids.length, timeoutMs: 1_000, now: new Date(Date.now() - HOUR_MS) },
		ids.length,
	);
}

beforeEach(() => {
	installRuntime();
	activeJobIds.length = 0;
	runningJobs = 0;
});

function createWatchdog(
	lastPollAt: number,
	callbacks: { stall?: () => void; escalated?: () => void } = {},
	options: { pollInFlight?: boolean } = {},
): WorkerWatchdogService {
	const watchdog = new WorkerWatchdogService();
	watchdog.registerPolling({
		getLastPollAt: () => lastPollAt,
		onStallDetected: () => callbacks.stall?.(),
		onEscalated: () => callbacks.escalated?.(),
		isPollInFlight: () => options.pollInFlight === true,
	});

	return watchdog;
}

/** `checkHealth` is private and driven by the watchdog's timer; tests call it directly. */
function checkHealth(watchdog: WorkerWatchdogService): void {
	Reflect.apply(Reflect.get(watchdog, "checkHealth"), watchdog, []);
}

describe("WorkerWatchdogService.checkHealth", () => {
	test("a fresh poll resets the failure streak and detects nothing", () => {
		const stalls: number[] = [];
		const watchdog = createWatchdog(Date.now(), { stall: () => stalls.push(1) });

		checkHealth(watchdog);
		checkHealth(watchdog);

		expect(stalls).toHaveLength(0);
		expect(watchdog.getState().consecutiveFailures).toBe(0);
	});

	test("an idle watchdog leaves the stall streak untouched", () => {
		const stalls: number[] = [];
		const watchdog = createWatchdog(Date.now() - 120_000, { stall: () => stalls.push(1) });

		checkHealth(watchdog);
		checkHealth(watchdog);

		expect(stalls).toHaveLength(0);
		expect(watchdog.getState().consecutiveFailures).toBe(0);
	});

	test("a poll in flight still escalates a stall with no running job", () => {
		let escalations = 0;
		const watchdog = createWatchdog(
			Date.now() - 120_000,
			{
				escalated: () => {
					escalations += 1;
				},
			},
			{ pollInFlight: true },
		);

		checkHealth(watchdog);
		checkHealth(watchdog);
		checkHealth(watchdog);

		expect(escalations).toBe(1);
	});

	test("a stalled running job nudges the poller and escalates after three consecutive stalls", () => {
		runningJobs = 1;
		const stalls: number[] = [];
		let escalations = 0;
		// Last poll far beyond any scaled threshold (≤ 2 × 15 s).
		const watchdog = createWatchdog(Date.now() - 120_000, {
			stall: () => stalls.push(stalls.length + 1),
			escalated: () => {
				escalations += 1;
			},
		});

		checkHealth(watchdog);
		checkHealth(watchdog);
		checkHealth(watchdog);
		expect(stalls).toEqual([1, 2, 3]);
		expect(escalations).toBe(1);
		expect(watchdog.getState().consecutiveFailures).toBe(3);

		// A 4th stall nudges but does not re-escalate.
		checkHealth(watchdog);
		expect(stalls).toEqual([1, 2, 3, 4]);
		expect(escalations).toBe(1);
	});

	test("escalates after the configured number of consecutive stalls", () => {
		runningJobs = 1;
		let escalations = 0;
		systemSettingsStore.setRuntimeValue("workers.scheduling.watchdogEscalateAfterStalls", 2);
		const watchdog = createWatchdog(Date.now() - 120_000, {
			escalated: () => {
				escalations++;
			},
		});

		checkHealth(watchdog);
		expect(escalations).toBe(0);
		checkHealth(watchdog);
		expect(escalations).toBe(1);
	});

	test("a recovered poll resets the streak, so escalation needs 3 fresh stalls", () => {
		runningJobs = 1;
		let lastPollAt = Date.now() - 120_000;
		const watchdog = new WorkerWatchdogService();
		watchdog.registerPolling({
			getLastPollAt: () => lastPollAt,
			onStallDetected: () => {
				// intentionally empty
			},
			onEscalated: () => {
				// intentionally empty
			},
		});

		checkHealth(watchdog);
		checkHealth(watchdog);
		expect(watchdog.getState().consecutiveFailures).toBe(2);

		// Poller recovered.
		lastPollAt = Date.now();
		checkHealth(watchdog);
		expect(watchdog.getState().consecutiveFailures).toBe(0);

		// Streak restarts from zero — two stalls are not enough to escalate.
		lastPollAt = Date.now() - 120_000;
		checkHealth(watchdog);
		checkHealth(watchdog);
		expect(watchdog.getState().consecutiveFailures).toBe(2);
	});
});

describe("WorkerWatchdogService recovery visibility", () => {
	test("getState counts the orphaned jobs requeued since start and dates the latest pass", async () => {
		// Pinned so the dead runner's lease has ended and the pass is dated to a known instant.
		setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		await seedOrphanedJobs([Bun.randomUUIDv7(), Bun.randomUUIDv7(), Bun.randomUUIDv7()]);
		const watchdog = new WorkerWatchdogService();

		expect(watchdog.getState()).toMatchObject({ recoveredJobs: 0 });
		expect(watchdog.getState().lastRecoveredAt).toBeUndefined();

		expect(await watchdog.recoverOrphaned()).toBe(3);
		expect(watchdog.getState()).toMatchObject({ recoveredJobs: 3, lastRecoveredAt: "2026-01-01T00:00:00.000Z" });
	});

	test("an empty pass leaves the counters untouched", async () => {
		const watchdog = new WorkerWatchdogService();

		expect(await watchdog.recoverOrphaned()).toBe(0);
		expect(watchdog.getState()).toMatchObject({ recoveredJobs: 0 });
		expect(watchdog.getState().lastRecoveredAt).toBeUndefined();
	});
});

describe("WorkerWatchdogService.recoverOrphaned", () => {
	test("excludes jobs still claimed by the live pool", async () => {
		const live = Bun.randomUUIDv7();
		const orphan = Bun.randomUUIDv7();
		await seedOrphanedJobs([live, orphan]);
		activeJobIds.push(live);
		const watchdog = new WorkerWatchdogService();

		expect(await watchdog.recoverOrphaned()).toBe(1);
		expect(await workerJobRepository.findItem(live)).toMatchObject({ status: "running" });
		expect(await workerJobRepository.findItem(orphan)).toMatchObject({ status: "pending" });
	});

	test("a failed pass requeues nothing and returns zero", async () => {
		const orphans = [Bun.randomUUIDv7(), Bun.randomUUIDv7()];
		await seedOrphanedJobs(orphans);
		// The pool lookup fails before any repository call.
		installRuntime(() => {
			throw new Error("pool unavailable");
		});
		const watchdog = new WorkerWatchdogService();

		expect(await watchdog.recoverOrphaned()).toBe(0);
		for (const id of orphans) {
			expect(await workerJobRepository.findItem(id)).toMatchObject({ status: "running" });
		}
		expect(watchdog.getState()).toMatchObject({ recoveredJobs: 0 });
	});

	test("an exhausted orphaned parent fails and unprimes its dependent metadata refresh batch", async () => {
		await workerOperationRepository.create({ id: "op-orphan", type: "test" });
		await workerJobRepository.enqueue({
			id: "orphan-parent",
			workerId: WORKER_ID,
			operationId: "op-orphan",
			data: "{}",
			priority: 0,
			maxAttempts: 1,
			backoffType: "fixed",
			backoffDelayMs: 1_000,
			runAt: new Date(0),
		});
		await workerJobRepository.enqueue({
			id: "orphan-child",
			workerId: "metadata-refresh",
			operationId: "op-orphan",
			dependsOnJobId: "orphan-parent",
			dedupeKey: "m-orphan",
			data: "{}",
			priority: 0,
			maxAttempts: 3,
			backoffType: "fixed",
			backoffDelayMs: 1_000,
			runAt: new Date(Date.now() + HOUR_MS),
		});
		await workerJobRepository.claimNextBatch(
			{ workerId: WORKER_ID, runnerId: "dead-runner", concurrency: 1, timeoutMs: 1_000, now: new Date(Date.now() - HOUR_MS) },
			1,
		);
		const runs: string[] = [];
		metadataRefreshCoordinator.prime(
			"m-orphan",
			"all",
			(scope) => {
				runs.push(`primed:${scope}`);
				return Promise.resolve();
			},
			"refresh",
		);
		try {
			expect(await new WorkerWatchdogService().recoverOrphaned()).toBe(1);

			expect(await workerJobRepository.findItem("orphan-parent")).toMatchObject({ status: "failed" });
			expect(await workerJobRepository.findItem("orphan-child")).toMatchObject({ status: "cancelled" });
			const refresh = metadataRefreshCoordinator.request(
				"m-orphan",
				"images",
				(scope) => {
					runs.push(`refresh:${scope}`);
					return Promise.resolve(scope);
				},
				"refresh",
			);
			await expect(refresh).resolves.toBe("images");
			expect(runs).toEqual(["refresh:images"]);
		} finally {
			metadataRefreshCoordinator.unprime("m-orphan", "refresh");
		}
	});
});

describe("WorkerWatchdogService health check failures", () => {
	test("a throwing health check is logged once", async () => {
		runningJobs = 1;
		systemSettingsStore.setRuntimeValue("workers.scheduling.watchdogIntervalMs", 1_000);
		const failure = new Error("poll clock unavailable");
		let reads = 0;
		const watchdog = new WorkerWatchdogService();
		watchdog.registerPolling({
			getLastPollAt: () => {
				reads++;
				if (reads === 1) throw failure;

				return Date.now();
			},
			onStallDetected: () => undefined,
		});
		const errors: unknown[][] = [];
		const errorStub = stubMethod(watchdog.logger, "error", (...args: unknown[]) => {
			errors.push(args);
		});

		try {
			watchdog.start();
			await waitFor(() => errors.length === 1, 4_000);
			await Bun.sleep(30);

			expect(errors).toEqual([["Worker watchdog health check failed", failure]]);
			expect(watchdog.getState().running).toBe(true);
		} finally {
			watchdog.stop();
			errorStub.restore();
		}
	});
});

afterEach(() => {
	setSystemTime();
	systemSettingsStore.clearRuntimeValues();
	activeJobIds.length = 0;
	runningJobs = 0;
	restoreWorkerRuntime();
});
