import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";

import type { WorkerDefinition } from "@reelvault/sdk/common";
import { eq } from "drizzle-orm";

import { systemResourcesService } from "@/config/system-resources.service";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { metadataRefreshCoordinator } from "@/services/catalog/metadata/refresh/metadata-refresh.coordinator";
// The service singleton installs the production runtime at import; the test restores it afterwards.
import { workerService } from "@/workers/worker.service";
import { withClaimPacing, type WorkerClaimPacing } from "@/workers/worker.types";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { createMockWorkerRuntime } from "../../../tests/helpers/worker-runtime.helper";
import { WorkerPollingService } from "./worker-polling.service";
import { setWorkerRuntime } from "./worker.runtime";

// Pending, claimed and running jobs run against the migrated test database through the real claim.
// The worker pool is the one fake: it starts threads, so the fake records what would start and keeps the slot count.
const db = useTestDatabase();
const definition: WorkerDefinition = {
	id: "w-poll",
	handler: async () => undefined,
	concurrency: 2,
	timeoutMs: 60_000,
};
const secondDefinition: WorkerDefinition = { ...definition, id: "w-poll-2" };
const thirdDefinition: WorkerDefinition = { ...definition, id: "w-poll-3" };
const protectedDefinition: WorkerDefinition = { ...definition, id: "stream-init" };
const metadataDefinition: WorkerDefinition = { ...definition, id: "metadata-refresh" };
const unknownDefinition: WorkerDefinition = { ...definition, id: "w-unknown" };
/** Whether "w-unknown" is registered again; the unregistered-worker tests flip it. */
let unknownWorkerRegistered = false;
const pacedPacing: WorkerClaimPacing = { cooldownMs: () => 5_000, pausedUntilMs: 0 };
const pacedDefinition: WorkerDefinition = withClaimPacing({ ...definition, id: "w-paced", concurrency: 1 }, pacedPacing);

const started: string[] = [];
const runningCounts = new Map<string, number>();
let totalRunning = 0;
let maxRunning = 0;
let activeJobIds: string[] = [];
const activeStubs: Array<{ restore(): void }> = [];

beforeEach(() => {
	setWorkerRuntime(
		createMockWorkerRuntime({
			registry: {
				get: (id: string) => {
					if (id === definition.id) return definition;
					if (id === secondDefinition.id) return secondDefinition;
					if (id === thirdDefinition.id) return thirdDefinition;
					if (id === protectedDefinition.id) return protectedDefinition;
					if (id === metadataDefinition.id) return metadataDefinition;
					if (id === pacedDefinition.id) return pacedDefinition;
					if (id === unknownDefinition.id && unknownWorkerRegistered) return unknownDefinition;

					return undefined;
				},
				// The flooding workers come before the protected one on purpose:
				// claim order alone must never let them take every slot.
				getAll: () => [
					definition,
					secondDefinition,
					thirdDefinition,
					protectedDefinition,
					metadataDefinition,
					pacedDefinition,
					...(unknownWorkerRegistered ? [unknownDefinition] : []),
				],
			},
			pool: {
				get totalRunningCount() {
					return totalRunning;
				},
				runningCountFor: (workerId: string) => runningCounts.get(workerId) ?? 0,
				getActiveJobIds: () => [...activeJobIds],
				start: (_definition, item) => {
					started.push(item.id);
					totalRunning += 1;
					maxRunning = Math.max(maxRunning, totalRunning);
				},
			},
		}),
	);
	started.length = 0;
	runningCounts.clear();
	totalRunning = 0;
	maxRunning = 0;
	activeJobIds = [];
	pacedPacing.pausedUntilMs = 0;
	unknownWorkerRegistered = false;
});

afterEach(() => {
	setSystemTime();
	systemSettingsStore.clearRuntimeValues();
	for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
	setWorkerRuntime({ registry: workerService.registry, pool: workerService.pool, queue: workerService.queue });
});

async function insertJob(id: string, workerId: string, overrides: Partial<typeof schema.workerJobs.$inferInsert> = {}): Promise<void> {
	await db
		.client()
		.insert(schema.workerJobs)
		.values({ id, workerId, data: "{}", status: "pending", runAt: new Date(Date.now() - 60_000), ...overrides });
}

async function jobRow(id: string) {
	const [row] = await db.client().select().from(schema.workerJobs).where(eq(schema.workerJobs.id, id));

	return row;
}

async function pollOnce(polling: WorkerPollingService): Promise<void> {
	polling.start();
	try {
		await polling.poll();
	} finally {
		await polling.stop();
	}
}

/**
 * Starts polling and drains its initial debounced poll (and the first
 * discovery sweep), so the explicit polls that follow are the only claim
 * passes — the next scheduled poll is a second away.
 */
async function startSettledPolling(): Promise<WorkerPollingService> {
	const polling = new WorkerPollingService();
	polling.start();
	await polling.poll();
	await Bun.sleep(20);

	return polling;
}

/** Waits until `condition` holds, polling a bounded number of times so a poll that never runs fails loudly. */
async function until(condition: () => boolean, attempts = 200): Promise<void> {
	for (let attempt = 0; attempt < attempts && !condition(); attempt++) await Bun.sleep(5);
	if (!condition()) throw new Error("The expected poll never happened");
}

describe("WorkerPollingService.poll", () => {
	test("claims nothing while the global pool is saturated", async () => {
		activeStubs.push(stubMethod(systemResourcesService, "getWorkerPoolMaxConcurrent", () => 4));
		totalRunning = 4;
		await insertJob("job-1", "w-poll");

		await pollOnce(new WorkerPollingService());

		expect(started).toEqual([]);
		expect((await jobRow("job-1"))?.status).toBe("pending");
	});

	test("claims at most the worker's concurrency, tags the claimed jobs with this runner and a timeout lease, and leaves the rest pending", async () => {
		setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		await insertJob("job-1", "w-poll", { runAt: new Date(Date.now() - 3000) });
		await insertJob("job-2", "w-poll", { runAt: new Date(Date.now() - 2000) });
		await insertJob("job-3", "w-poll", { runAt: new Date(Date.now() - 1000) });
		const polling = new WorkerPollingService();
		polling.setRunnerId("runner-1");

		await pollOnce(polling);

		expect(started).toEqual(["job-1", "job-2"]);
		expect(await jobRow("job-1")).toMatchObject({ status: "running", runnerId: "runner-1" });
		expect((await jobRow("job-3"))?.status).toBe("pending");
		// The lease runs for the worker's timeout from the claim.
		expect((await jobRow("job-1"))?.leaseUntil).toEqual(new Date("2026-01-01T00:01:00.000Z"));
	});

	test("skips a paced worker during its cooldown while other workers are claimed, then claims it once the cooldown ends", async () => {
		setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		pacedPacing.pausedUntilMs = Date.now() + 60_000;
		await insertJob("job-paced", "w-paced");
		await insertJob("job-free", "w-poll");

		await pollOnce(new WorkerPollingService());

		expect(started).toEqual(["job-free"]);
		expect((await jobRow("job-paced"))?.status).toBe("pending");

		// The cooldown is over: the next poll claims the paced job.
		pacedPacing.pausedUntilMs = Date.now() - 1;
		await pollOnce(new WorkerPollingService());

		expect(started).toEqual(["job-free", "job-paced"]);
	});

	test("does not reclaim a job this process is still running, even when its lease has expired", async () => {
		await insertJob("job-live", "w-poll", {
			status: "running",
			runnerId: "runner-1",
			startedAt: new Date(Date.now() - 120_000),
			leaseUntil: new Date(Date.now() - 60_000),
		});
		await insertJob("job-free", "w-poll");
		activeJobIds = ["job-live"];

		await pollOnce(new WorkerPollingService());

		expect(started).toEqual(["job-free"]);
		expect((await jobRow("job-live"))?.status).toBe("running");
	});

	test("skips workers with no free slots and leaves an unregistered worker's job pending during the grace window", async () => {
		setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		runningCounts.set("w-poll", 2); // at its concurrency of 2, so no free slots
		await insertJob("job-busy", "w-poll");
		await insertJob("job-unknown", "w-unknown");

		await pollOnce(new WorkerPollingService());

		expect(started).toEqual([]);
		expect((await jobRow("job-busy"))?.status).toBe("pending");
		expect((await jobRow("job-unknown"))?.status).toBe("pending");
		expect((await jobRow("job-unknown"))?.result).toBeNull();
	});

	test("stops claiming once the global pool fills up mid-poll", async () => {
		activeStubs.push(stubMethod(systemResourcesService, "getWorkerPoolMaxConcurrent", () => 4));
		// One slot is left in the global pool, so only the first worker that claims gets it.
		totalRunning = 3;
		await insertJob("job-a1", "w-poll", { runAt: new Date(Date.now() - 3000) });
		await insertJob("job-a2", "w-poll", { runAt: new Date(Date.now() - 2000) });
		await insertJob("job-b1", "w-poll-2", { runAt: new Date(Date.now() - 1000) });

		await pollOnce(new WorkerPollingService());

		expect(started).toHaveLength(1);
		const pending = [await jobRow("job-a1"), await jobRow("job-a2"), await jobRow("job-b1")].filter((row) => row?.status === "pending");
		expect(pending).toHaveLength(2);
	});
});

describe("WorkerPollingService superseded polls", () => {
	test("a poll superseded during its claim releases its rows instead of overshooting the pool cap", async () => {
		activeStubs.push(stubMethod(systemResourcesService, "getWorkerPoolMaxConcurrent", () => 2));
		await insertJob("job-a1", "w-poll", { runAt: new Date(Date.now() - 4000) });
		await insertJob("job-a2", "w-poll", { runAt: new Date(Date.now() - 3000) });
		await insertJob("job-b1", "w-poll-2", { runAt: new Date(Date.now() - 2000) });
		await insertJob("job-b2", "w-poll-2", { runAt: new Date(Date.now() - 1000) });

		let claims = 0;
		let releaseFirstClaim!: () => void;
		const firstClaimHeld = new Promise<void>((resolve) => {
			releaseFirstClaim = resolve;
		});
		const realClaim = workerJobRepository.claimNextBatchMany.bind(workerJobRepository);
		activeStubs.push(
			stubMethod(workerJobRepository, "claimNextBatchMany", async (...args: Parameters<typeof realClaim>) => {
				const batches = await realClaim(...args);
				claims++;
				// Hold the first pass after its real claim, so the watchdog supersedes it
				// while its rows are already `running` but not yet started.
				if (claims === 1) await firstClaimHeld;

				return batches;
			}),
		);

		let releaseFinished!: () => void;
		const releaseDone = new Promise<void>((resolve) => {
			releaseFinished = resolve;
		});
		const realRelease = workerJobRepository.releaseClaimed.bind(workerJobRepository);
		activeStubs.push(
			stubMethod(workerJobRepository, "releaseClaimed", async (...args: Parameters<typeof realRelease>) => {
				const released = await realRelease(...args);
				releaseFinished();

				return released;
			}),
		);

		const polling = new WorkerPollingService();
		polling.start();
		try {
			await until(() => claims === 1);
			polling.recoverFromStall();
			// The replacement poll claims the other worker's rows while the first claim is held.
			await until(() => started.length === 2);
			expect(maxRunning).toBe(2);

			releaseFirstClaim();
			await releaseDone;

			// The superseded pass never started its rows: the cap held and they returned to pending.
			expect(maxRunning).toBe(2);
			expect(started).toHaveLength(2);
			const rows = await db.client().select().from(schema.workerJobs);
			expect(
				rows
					.filter((row) => row.status === "running")
					.map((row) => row.id)
					.toSorted(),
			).toEqual([...started].toSorted());
			const released = rows.filter((row) => row.status === "pending");
			expect(released).toHaveLength(2);
			expect(released.every((row) => row.claimToken === null && row.startedAt === null && row.attempts === 0)).toBe(true);
		} finally {
			releaseFirstClaim();
			await polling.stop();
		}
	});
});

describe("WorkerPollingService blocked metadata refresh", () => {
	test("a job cancelled by its failed parent drops the batch primed behind it", async () => {
		await insertJob("parent-failed", "w-poll", { status: "failed", completedAt: new Date() });
		await insertJob("job-md-blocked", "metadata-refresh", { dedupeKey: "m-blocked", dependsOnJobId: "parent-failed" });
		const runs: string[] = [];
		metadataRefreshCoordinator.prime(
			"m-blocked",
			"all",
			(scope) => {
				runs.push(`primed:${scope}`);
				return Promise.resolve();
			},
			"refresh",
		);
		try {
			await pollOnce(new WorkerPollingService());

			expect((await jobRow("job-md-blocked"))?.status).toBe("cancelled");
			const refresh = metadataRefreshCoordinator.request(
				"m-blocked",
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
			metadataRefreshCoordinator.unprime("m-blocked", "refresh");
		}
	});

	test("a lease-exhausted parent fails and drops the batch primed behind its dependent metadata job", async () => {
		await insertJob("parent-expired", "w-poll", {
			status: "running",
			attempts: 1,
			maxAttempts: 1,
			leaseUntil: new Date(Date.now() - 60_000),
			runnerId: "dead-runner",
			claimToken: "dead-token",
		});
		await insertJob("job-md-orphan", "metadata-refresh", { dedupeKey: "m-expired", dependsOnJobId: "parent-expired" });
		await insertJob("job-keep-poll", "w-poll");
		const runs: string[] = [];
		metadataRefreshCoordinator.prime(
			"m-expired",
			"all",
			(scope) => {
				runs.push(`primed:${scope}`);
				return Promise.resolve();
			},
			"refresh",
		);
		try {
			await pollOnce(new WorkerPollingService());

			expect((await jobRow("parent-expired"))?.status).toBe("failed");
			expect((await jobRow("job-md-orphan"))?.status).toBe("cancelled");
			const refresh = metadataRefreshCoordinator.request(
				"m-expired",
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
			metadataRefreshCoordinator.unprime("m-expired", "refresh");
		}
	});
});

describe("WorkerPollingService unregistered workers", () => {
	test("waits for the configured grace before failing an unregistered worker's job", async () => {
		systemSettingsStore.setRuntimeValue("workers.scheduling.unregisteredGraceMs", 10_000);
		setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		await insertJob("job-grace", "w-unknown");
		const polling = new WorkerPollingService();
		polling.start();
		try {
			await polling.poll();
			setSystemTime(new Date("2026-01-01T00:00:09.000Z"));
			await polling.poll();
			expect((await jobRow("job-grace"))?.status).toBe("pending");

			// Past both the 10 s grace window and the 60 s discovery sweep cadence.
			setSystemTime(new Date("2026-01-01T00:01:01.000Z"));
			await polling.poll();
			expect((await jobRow("job-grace"))?.status).toBe("failed");
		} finally {
			await polling.stop();
		}
	});

	test("fails a long-unregistered worker's jobs once with a stable code and synced operation counters", async () => {
		setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		await db.client().insert(schema.workerOperations).values({
			id: "op-unknown",
			type: "test",
			status: "pending",
			totalItems: 1,
			pendingItems: 1,
		});
		await insertJob("job-op", "w-unknown", { operationId: "op-unknown", attempts: 2 });
		await insertJob("job-solo", "w-unknown", { attempts: 1 });
		const polling = new WorkerPollingService();
		let warnings = 0;
		activeStubs.push(
			stubMethod(polling.logger, "warn", () => {
				warnings++;
			}),
		);
		polling.start();
		try {
			await polling.poll();
			// Past both the 30 s grace window and the 60 s discovery sweep cadence.
			setSystemTime(new Date("2026-01-01T00:01:01.000Z"));
			await polling.poll();

			expect((await jobRow("job-op"))?.status).toBe("failed");
			expect(JSON.parse((await jobRow("job-op"))?.result ?? "null")).toMatchObject({
				code: "worker.unregistered",
				jobId: "job-op",
				jobType: "w-unknown",
				attempts: 2,
				labelKey: "worker.unregistered",
			});
			expect((await jobRow("job-solo"))?.status).toBe("failed");
			expect(JSON.parse((await jobRow("job-solo"))?.result ?? "null")).toMatchObject({
				code: "worker.unregistered",
				jobId: "job-solo",
				attempts: 1,
			});
			const [operation] = await db.client().select().from(schema.workerOperations).where(eq(schema.workerOperations.id, "op-unknown"));
			expect(operation).toMatchObject({
				status: "failed",
				pendingItems: 0,
				failedItems: 1,
				runningItems: 0,
				completedItems: 0,
				progressPercent: 100,
				completedAt: new Date("2026-01-01T00:01:01.000Z"),
			});
			expect(warnings).toBe(1);

			await insertJob("job-late", "w-unknown");
			// The next discovery sweep still sees the worker, but it is handled only once per process.
			setSystemTime(new Date("2026-01-01T00:02:02.000Z"));
			await polling.poll();

			expect((await jobRow("job-late"))?.status).toBe("pending");
			expect(warnings).toBe(1);
		} finally {
			await polling.stop();
		}
	});

	test("retries terminalizing an unregistered worker's jobs after the write fails", async () => {
		setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		await insertJob("job-retry", "w-unknown");
		const polling = new WorkerPollingService();
		polling.start();
		try {
			await polling.poll(); // opens the grace window
			db.sqlite().run(
				"CREATE TRIGGER fail_worker_jobs_update BEFORE UPDATE ON worker_jobs BEGIN SELECT RAISE(ABORT, 'injected write failure'); END",
			);
			setSystemTime(new Date("2026-01-01T00:01:01.000Z"));
			await polling.poll(); // the terminalize write rejects
			expect((await jobRow("job-retry"))?.status).toBe("pending");

			db.sqlite().run("DROP TRIGGER fail_worker_jobs_update");
			setSystemTime(new Date("2026-01-01T00:02:02.000Z"));
			await polling.poll(); // the next discovery sweep retries it
			expect((await jobRow("job-retry"))?.status).toBe("failed");
		} finally {
			db.sqlite().run("DROP TRIGGER IF EXISTS fail_worker_jobs_update");
			await polling.stop();
		}
	});

	test("terminalizes again after the worker re-registers and disappears", async () => {
		setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		await insertJob("job-first", "w-unknown");
		const polling = new WorkerPollingService();
		polling.start();
		try {
			await polling.poll(); // opens the grace window
			setSystemTime(new Date("2026-01-01T00:01:01.000Z"));
			await polling.poll(); // first terminalize
			expect((await jobRow("job-first"))?.status).toBe("failed");

			unknownWorkerRegistered = true;
			await insertJob("job-revived", "w-unknown");
			setSystemTime(new Date("2026-01-01T00:01:02.000Z"));
			await polling.poll(); // the worker is back: its handled mark is cleared and its job is claimed
			expect(started).toContain("job-revived");

			unknownWorkerRegistered = false;
			await insertJob("job-second", "w-unknown");
			setSystemTime(new Date("2026-01-01T00:02:03.000Z"));
			await polling.poll(); // the next discovery sweep opens a fresh grace window
			setSystemTime(new Date("2026-01-01T00:03:05.000Z"));
			await polling.poll(); // second terminalize
			expect((await jobRow("job-second"))?.status).toBe("failed");
		} finally {
			await polling.stop();
		}
	});
});

describe("WorkerPollingService wake-up drain", () => {
	test("a job that arrives during an in-flight poll is picked up by a follow-up poll", async () => {
		let claims = 0;
		let releaseFirstPoll!: () => void;
		const firstPollHeld = new Promise<void>((resolve) => {
			releaseFirstPoll = resolve;
		});
		const realClaim = workerJobRepository.claimNextBatchMany.bind(workerJobRepository);
		activeStubs.push(
			stubMethod(workerJobRepository, "claimNextBatchMany", async (...args: Parameters<typeof realClaim>) => {
				claims++;
				const batches = await realClaim(...args);
				// Hold only the first poll in flight, after its real claim has run.
				if (claims === 1) await firstPollHeld;

				return batches;
			}),
		);
		await insertJob("job-1", "w-poll");
		const polling = new WorkerPollingService();
		polling.start();
		await until(() => claims === 1);

		await insertJob("job-2", "w-poll");
		polling.triggerPoll();
		releaseFirstPoll();

		// The regular poll only runs after the one-second interval, so a 200 ms window passes only if the drain ran.
		await until(() => started.length === 2, 40);
		expect(started).toEqual(["job-1", "job-2"]);
		await polling.stop();
	});
});

describe("WorkerPollingService cross-worker fairness", () => {
	test("starts the second worker's job in the first poll instead of draining the first worker's queue", async () => {
		activeStubs.push(stubMethod(systemResourcesService, "getWorkerPoolMaxConcurrent", () => 2));
		const polling = await startSettledPolling();
		try {
			await insertJob("job-a1", "w-poll", { runAt: new Date(Date.now() - 3000) });
			await insertJob("job-a2", "w-poll", { runAt: new Date(Date.now() - 2000) });
			await insertJob("job-a3", "w-poll", { runAt: new Date(Date.now() - 1000) });
			await insertJob("job-b1", "w-poll-2");

			await polling.poll();

			expect(started).toEqual(["job-a1", "job-b1"]);
			expect((await jobRow("job-a2"))?.status).toBe("pending");
			expect((await jobRow("job-a3"))?.status).toBe("pending");
		} finally {
			await polling.stop();
		}
	});

	test("rotates the only pool slot to the second worker on the next poll", async () => {
		activeStubs.push(stubMethod(systemResourcesService, "getWorkerPoolMaxConcurrent", () => 1));
		const polling = await startSettledPolling();
		try {
			await insertJob("job-a1", "w-poll", { runAt: new Date(Date.now() - 2000) });
			await insertJob("job-a2", "w-poll", { runAt: new Date(Date.now() - 1000) });
			await insertJob("job-b1", "w-poll-2");

			await polling.poll();
			expect(started).toEqual(["job-a1"]);

			// The mock pool never finishes a job on its own; freeing its only
			// slot stands in for job-a1 completing.
			totalRunning = 0;
			await polling.poll();

			expect(started).toEqual(["job-a1", "job-b1"]);
			expect((await jobRow("job-a2"))?.status).toBe("pending");
		} finally {
			await polling.stop();
		}
	});

	test("gives the only pool slot to the protected stream worker ahead of a flooding worker", async () => {
		activeStubs.push(stubMethod(systemResourcesService, "getWorkerPoolMaxConcurrent", () => 1));
		const polling = await startSettledPolling();
		try {
			await insertJob("job-a1", "w-poll", { runAt: new Date(Date.now() - 2000) });
			await insertJob("job-a2", "w-poll", { runAt: new Date(Date.now() - 1000) });
			await insertJob("job-p1", "stream-init");

			await polling.poll();

			expect(started).toEqual(["job-p1"]);
			expect((await jobRow("job-a1"))?.status).toBe("pending");
			expect((await jobRow("job-a2"))?.status).toBe("pending");
		} finally {
			await polling.stop();
		}
	});

	test("starts later workers in the same poll when the first worker's jobs are all parent-blocked", async () => {
		activeStubs.push(stubMethod(systemResourcesService, "getWorkerPoolMaxConcurrent", () => 2));
		const polling = await startSettledPolling();
		try {
			await insertJob("job-parent", "w-poll", { runAt: new Date(Date.now() + 60_000) });
			await insertJob("job-blocked-1", "w-poll", { dependsOnJobId: "job-parent", runAt: new Date(Date.now() - 2000) });
			await insertJob("job-blocked-2", "w-poll", { dependsOnJobId: "job-parent", runAt: new Date(Date.now() - 1000) });
			await insertJob("job-m1", "w-poll-2");
			await insertJob("job-v1", "w-poll-3");

			await polling.poll();

			expect(started).toEqual(["job-m1", "job-v1"]);
			expect((await jobRow("job-blocked-1"))?.status).toBe("pending");
			expect((await jobRow("job-blocked-2"))?.status).toBe("pending");
			expect((await jobRow("job-parent"))?.status).toBe("pending");
		} finally {
			await polling.stop();
		}
	});
});
