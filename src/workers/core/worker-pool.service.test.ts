import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";

import type { WorkerDefinition } from "@reelvault/sdk/common";
import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { type WorkerItem, workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { metadataRefreshCoordinator } from "@/services/catalog/metadata/refresh/metadata-refresh.coordinator";
import { DomainError } from "@/utils/errors/domain.errors";
import { WORKER_DEFERRED } from "@/workers/worker.types";

import { type MethodStub, stubMethod } from "../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { withTopLevelTransactionCount } from "../../../tests/helpers/transaction-count.helper";
import { waitFor } from "../../../tests/helpers/wait.helper";
import { createMockWorkerRuntime, restoreWorkerRuntime } from "../../../tests/helpers/worker-runtime.helper";
import { WorkerExecutionPoolService } from "./worker-pool.service";
import { WorkerWatchdogService } from "./worker-watchdog.service";
import { setWorkerRuntime } from "./worker.runtime";

// Jobs, schedule stats and admin notifications run against the migrated test database. Every job goes
// through the real claim, so the pool gets the runner, claim token and attempt count a production run gets.
// The job handlers are the one fake: they stand in for plugin code, and each test decides how its handler ends.
const db = useTestDatabase();
const WORKER_ID = "test-worker";
const RUNNER_ID = "test-runner";
/** Unique per test: the admin-failure dedup cache is process-wide and keyed by job id. */
let JOB_ID: string;
const TIMEOUT_MESSAGE = "Execution timed out after 5ms";
const BACKOFF_DELAY_MS = 5000;

let pool: WorkerExecutionPoolService;
const activeStubs: MethodStub[] = [];

beforeEach(() => {
	JOB_ID = `job-${crypto.randomUUID()}`;
	pool = new WorkerExecutionPoolService();
	pool.setRunnerId(RUNNER_ID);
});

afterEach(async () => {
	await pool.drain();
	for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
	restoreWorkerRuntime();
	setSystemTime();
});

/** A handler that settles only when its abort signal fires, rejecting with the abort reason. */
const abortableHandler: WorkerDefinition["handler"] = async ({ signal }) =>
	await new Promise((_resolve, reject) => {
		signal.addEventListener("abort", () => reject(signal.reason));
	});

function makeDefinition(handler: WorkerDefinition["handler"], timeoutMs = 1000, workerId = WORKER_ID): WorkerDefinition {
	return { id: workerId, timeoutMs, handler };
}

async function insertPendingJob(maxAttempts: number, workerId = WORKER_ID, jobId = JOB_ID): Promise<void> {
	await db
		.client()
		.insert(schema.workerJobs)
		.values({
			id: jobId,
			workerId,
			data: "{}",
			status: "pending",
			runAt: new Date(Date.now() - 60_000),
			maxAttempts,
			backoffType: "exponential",
			backoffDelayMs: BACKOFF_DELAY_MS,
		});
}

/** Claims the pending job the way the poller does, so the pool receives the row a production run would. */
async function claimJob(workerId = WORKER_ID, timeoutMs = 60_000): Promise<WorkerItem> {
	const [item] = await workerJobRepository.claimNextBatch({ workerId, runnerId: RUNNER_ID, concurrency: 1, timeoutMs, now: new Date() }, 1);
	if (!item) throw new Error("Expected the pending job to be claimed");

	return item;
}

async function jobRow(id = JOB_ID) {
	const [row] = await db.client().select().from(schema.workerJobs).where(eq(schema.workerJobs.id, id));

	return row;
}

async function scheduleRow(workerId = WORKER_ID) {
	const [row] = await db.client().select().from(schema.workerSchedules).where(eq(schema.workerSchedules.workerId, workerId));

	return row;
}

async function seedAdmin(): Promise<void> {
	await db
		.client()
		.insert(schema.users)
		.values({ id: "admin-1", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" });
}

async function adminNotifications() {
	return await db.client().select().from(schema.notifications);
}

/** The admin notice is written after the outcome, in a detached task. Waiting for it keeps that write inside the test. */
async function waitForNotifications() {
	await waitFor(async () => (await adminNotifications()).length > 0);

	return await adminNotifications();
}

describe("worker execution pool: outcomes", () => {
	test("completes a job, stores its result, records the run, and frees the slot", async () => {
		await insertPendingJob(3);
		let freed = 0;
		pool.onSlotFreed(() => {
			freed++;
		});

		pool.start(
			makeDefinition(() => ({ ok: true })),
			await claimJob(),
		);
		expect(pool.totalRunningCount).toBe(1);
		await pool.drain();

		expect(await jobRow()).toMatchObject({ status: "completed", result: '{"ok":true}' });
		expect(await scheduleRow()).toMatchObject({ lastStatus: "completed" });
		expect(pool.totalRunningCount).toBe(0);
		expect(freed).toBe(1);
	});

	test("announces a completed job but not one whose handler deferred it", async () => {
		setSystemTime(new Date(0));
		await insertPendingJob(3);
		const completedJobIds: string[] = [];
		activeStubs.push(
			stubMethod(realtimeService, "broadcastToAdmins", (event: string, payload: { jobId?: string }) => {
				if (event === "worker:job:completed" && payload.jobId) completedJobIds.push(payload.jobId);
			}),
		);

		pool.start(
			makeDefinition(() => ({ ok: true })),
			await claimJob(),
		);
		await pool.drain();
		// Positive control: a real completion is announced.
		expect(completedJobIds).toEqual([JOB_ID]);

		await insertPendingJob(3, WORKER_ID, "job-deferred");
		pool.start(
			makeDefinition(async ({ taskId, attempt }) => {
				const deferred = await workerJobRepository.deferRunning(taskId, attempt, new Date(Date.now() + 60_000), "deferred by the test");
				if (!deferred) throw new Error("Expected the running job to be deferred");

				return WORKER_DEFERRED;
			}),
			await claimJob(),
		);
		await pool.drain();

		// The deferred job was announced neither as completed nor as anything else.
		expect(completedJobIds).toEqual([JOB_ID]);
		expect(await jobRow("job-deferred")).toMatchObject({ status: "pending", runAt: new Date(60_000) });
	});

	test("commits a completed job and its schedule run in one terminal transaction", async () => {
		setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		await insertPendingJob(3);
		await db.client().insert(schema.workerSchedules).values({
			id: "schedule-1",
			workerId: WORKER_ID,
			triggers: [],
			isEnabled: true,
			lastStatus: "failed",
			lastDurationMs: 99,
		});

		const item = await claimJob();
		const { count } = await withTopLevelTransactionCount(async () => {
			pool.start(
				makeDefinition(() => ({ ok: true })),
				item,
			);
			await pool.drain();
		});

		expect(count).toBe(1);
		expect(await jobRow()).toMatchObject({ status: "completed", result: '{"ok":true}' });
		expect(await scheduleRow()).toMatchObject({
			lastStatus: "completed",
			lastRunAt: new Date("2026-01-01T00:00:00.000Z"),
			lastCompletedAt: new Date("2026-01-01T00:00:00.000Z"),
			lastDurationMs: 0,
			lastError: null,
		});
	});

	test("retries a failed job after its backoff while attempts remain", async () => {
		setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		await insertPendingJob(3);
		const item = await claimJob();

		pool.start(
			makeDefinition(() => {
				throw new Error("boom");
			}),
			item,
		);
		await pool.drain();

		const row = await jobRow();
		expect(row).toMatchObject({ status: "pending", error: "boom", attempts: 1 });
		// The first retry waits one base backoff after the failure. The clock is pinned, so the retry time is exact.
		expect(row?.runAt).toEqual(new Date("2026-01-01T00:00:05.000Z"));
	});

	test("fails a job permanently, records the failed run, and notifies administrators once attempts are exhausted", async () => {
		await seedAdmin();
		await insertPendingJob(1);

		pool.start(
			makeDefinition(() => {
				throw new Error("boom");
			}),
			await claimJob(),
		);
		await pool.drain();

		expect(await jobRow()).toMatchObject({ status: "failed", error: "boom" });
		expect(await scheduleRow()).toMatchObject({ lastStatus: "failed", lastError: "boom" });
		expect(await waitForNotifications()).toMatchObject([
			{
				userId: "admin-1",
				type: "worker_failed",
				data: {
					workerId: WORKER_ID,
					code: "worker.execution_failed",
					params: {},
					jobType: WORKER_ID,
					jobId: JOB_ID,
					attempts: 1,
					labelKey: "notification.worker_failed",
				},
			},
		]);
	});
});

describe("worker execution pool: metadata refresh cancellation", () => {
	async function insertDependentMetadataJob(parentId: string, metadataId: string): Promise<string> {
		const id = `child-${metadataId}`;
		await db
			.client()
			.insert(schema.workerJobs)
			.values({
				id,
				workerId: "metadata-refresh",
				dependsOnJobId: parentId,
				dedupeKey: metadataId,
				data: "{}",
				status: "pending",
				runAt: new Date(Date.now() + 60_000),
				maxAttempts: 3,
				backoffType: "fixed",
				backoffDelayMs: 1_000,
			});

		return id;
	}

	async function expectUnprimedAfterFailure(parentId: string, callback: () => Promise<void>): Promise<void> {
		const childId = await insertDependentMetadataJob(parentId, `m-${parentId}`);
		const runs: string[] = [];
		metadataRefreshCoordinator.prime(
			`m-${parentId}`,
			"all",
			(scope) => {
				runs.push(`primed:${scope}`);
				return Promise.resolve();
			},
			"refresh",
		);
		try {
			await callback();
			expect(await jobRow(parentId)).toMatchObject({ status: "failed" });
			expect(await jobRow(childId)).toMatchObject({ status: "cancelled" });
			const refresh = metadataRefreshCoordinator.request(
				`m-${parentId}`,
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
			metadataRefreshCoordinator.unprime(`m-${parentId}`, "refresh");
		}
	}

	test("a standalone permanently failed job unprimes the batch primed behind its dependent metadata job", async () => {
		await insertPendingJob(1);
		await expectUnprimedAfterFailure(JOB_ID, async () => {
			pool.start(
				makeDefinition(() => {
					throw new Error("boom");
				}),
				await claimJob(),
			);
			await pool.drain();
		});
		expect(await jobRow(JOB_ID)).toMatchObject({ status: "failed" });
	});

	test("a permanently failed job in the terminal batch unprimes the dependent metadata batch", async () => {
		const operationId = `op-${JOB_ID}`;
		const now = Math.floor(Date.now() / 1000);
		db.sqlite().run(
			"INSERT INTO worker_operations (id, type, status, total_items, pending_items, running_items, created_at, updated_at) VALUES (?, 'test', 'pending', 1, 1, 0, ?, ?)",
			[operationId, now, now],
		);
		await db
			.client()
			.insert(schema.workerJobs)
			.values({
				id: JOB_ID,
				workerId: WORKER_ID,
				operationId,
				data: "{}",
				status: "pending",
				runAt: new Date(Date.now() - 60_000),
				maxAttempts: 1,
				backoffType: "exponential",
				backoffDelayMs: BACKOFF_DELAY_MS,
			});
		await expectUnprimedAfterFailure(JOB_ID, async () => {
			pool.start(
				makeDefinition(() => {
					throw new Error("boom");
				}),
				await claimJob(),
			);
			await pool.drain();
		});
		expect(await jobRow(JOB_ID)).toMatchObject({ status: "failed" });
	});
});

describe("worker execution pool: failure reporting", () => {
	test("reports a permanently failed job to administrators with its error code", async () => {
		await insertPendingJob(1);
		const frames: Array<{ event: string; payload: { jobId: string; workerId: string; type: string; errorCode: string } }> = [];
		activeStubs.push(
			stubMethod(
				realtimeService,
				"broadcastToAdmins",
				(event: string, payload: { jobId: string; workerId: string; type: string; errorCode: string }) => {
					frames.push({ event, payload });
				},
			),
		);

		pool.start(
			makeDefinition(() => {
				throw new Error("boom");
			}),
			await claimJob(),
		);
		await pool.drain();

		expect(await jobRow()).toMatchObject({ status: "failed", error: "boom" });
		expect(frames).toEqual([
			{
				event: "worker:job:failed",
				payload: { jobId: JOB_ID, workerId: WORKER_ID, type: WORKER_ID, errorCode: "worker.execution_failed" },
			},
		]);
	});
});

describe("worker execution pool: failure details", () => {
	test("publishes and stores only stable failure details when a handler throws a DomainError", async () => {
		await seedAdmin();
		await insertPendingJob(1);

		pool.start(
			makeDefinition(() => {
				throw new DomainError("internal", "SELECT * from users at /srv/reelvault/secret.env with hunter2", {
					code: "media.file_missing",
					params: { entityId: "media-1", path: "/srv/reelvault/secret.env", secret: "hunter2" },
				});
			}),
			await claimJob(),
		);
		await pool.drain();

		const details = {
			code: "media.file_missing",
			params: { entityId: "media-1" },
			jobType: WORKER_ID,
			jobId: JOB_ID,
			attempts: 1,
			labelKey: "media.file_missing",
		};
		const notifications = await waitForNotifications();
		expect(notifications[0]?.data).toEqual({ workerId: WORKER_ID, ...details });
		expect(JSON.parse((await jobRow())?.result ?? "{}")).toEqual(details);

		const payload = JSON.stringify(notifications[0]?.data);
		expect(payload).not.toContain("hunter2");
		expect(payload).not.toContain("/srv/");
		expect(payload).not.toContain("SELECT");
	});
});

describe("worker execution pool: schedule write failures", () => {
	const REJECT_SCHEDULE_WRITES =
		"CREATE TRIGGER worker_schedules_reject BEFORE INSERT ON worker_schedules BEGIN SELECT RAISE(ABORT, 'forced schedule failure'); END";

	test("keeps a completed job when its schedule stats cannot be written", async () => {
		await insertPendingJob(3);
		db.sqlite().run(REJECT_SCHEDULE_WRITES);

		pool.start(
			makeDefinition(() => ({ ok: true })),
			await claimJob(),
		);
		await pool.drain();

		expect(await jobRow()).toMatchObject({ status: "completed", result: '{"ok":true}' });
		expect(await scheduleRow()).toBeUndefined();
	});

	test("keeps a permanently failed job when its schedule stats cannot be written", async () => {
		await insertPendingJob(1);
		db.sqlite().run(REJECT_SCHEDULE_WRITES);

		pool.start(
			makeDefinition(() => {
				throw new Error("boom");
			}),
			await claimJob(),
		);
		await pool.drain();

		expect(await jobRow()).toMatchObject({ status: "failed", error: "boom" });
		expect(await scheduleRow()).toBeUndefined();
	});
});

describe("worker execution pool: aborts and timeouts", () => {
	test("requeues a job for the next claim when its worker is rescued", async () => {
		await insertPendingJob(3);
		pool.start(makeDefinition(abortableHandler, 10_000), await claimJob());

		expect(pool.cancelAllForWorker(WORKER_ID, { requeue: true })).toBe(1);
		await pool.drain();

		const row = await jobRow();
		expect(row).toMatchObject({ status: "pending" });
		expect(row?.error).toStartWith("Requeued by rescue");
		expect((await claimJob()).id).toBe(JOB_ID);
	});

	test("requeues a job for the next claim when the engine shuts down", async () => {
		await insertPendingJob(3);
		pool.start(makeDefinition(abortableHandler, 10_000), await claimJob());

		pool.cancelAll();
		await pool.drain();

		const row = await jobRow();
		expect(row).toMatchObject({ status: "pending" });
		expect(row?.error).toStartWith("Requeued by shutdown");
	});

	test("fails a trickplay job instead of requeueing it past its restart budget", async () => {
		const trickplay = "trickplay-generate";
		await insertPendingJob(2, trickplay);

		pool.start(makeDefinition(abortableHandler, 10_000, trickplay), await claimJob(trickplay));
		pool.cancelAll();
		await pool.drain();
		expect(await jobRow()).toMatchObject({ status: "pending" });

		pool.start(makeDefinition(abortableHandler, 10_000, trickplay), await claimJob(trickplay));
		pool.cancelAll();
		await pool.drain();

		const row = await jobRow();
		expect(row).toMatchObject({ status: "failed" });
		expect(row?.error).toBe("Requeued by shutdown after 2 of 2 attempts");
	});

	test("cancels a running job, records the cancelled run, and frees its slot", async () => {
		await insertPendingJob(3);
		pool.start(makeDefinition(abortableHandler, 10_000), await claimJob());

		expect(pool.cancel(JOB_ID)).toBe(true);
		await pool.drain();

		expect(await jobRow()).toMatchObject({ status: "cancelled" });
		expect(await scheduleRow()).toMatchObject({ lastStatus: "cancelled" });
		expect(pool.totalRunningCount).toBe(0);
	});

	// A timeout is a failed attempt, not a user cancellation: retry while attempts remain, never cancel the job.
	test("retries a timed-out job instead of cancelling it", async () => {
		await insertPendingJob(3);
		pool.start(makeDefinition(abortableHandler, 5), await claimJob());

		await pool.drain();

		expect(await jobRow()).toMatchObject({ status: "pending", error: TIMEOUT_MESSAGE });
	});

	test("reclaims the slot when a non-cooperative handler keeps extending its timeout after abort", async () => {
		await insertPendingJob(3);
		const shortGracePool = new WorkerExecutionPoolService(30);
		shortGracePool.setRunnerId(RUNNER_ID);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const handler: WorkerDefinition["handler"] = async ({ extendTimeout }) => {
			const extender = setInterval(() => extendTimeout?.(10), 20);
			try {
				await gate; // deliberately ignores the abort signal
			} finally {
				clearInterval(extender);
			}

			return { ok: true };
		};

		try {
			shortGracePool.start(makeDefinition(handler, 5), await claimJob());
			await waitFor(() => shortGracePool.totalRunningCount === 0);
			expect(await jobRow()).toMatchObject({ status: "failed" });
		} finally {
			release();
			await shortGracePool.drain();
		}
	});
});

describe("worker execution pool: force-release finalization", () => {
	test("keeps a force-released timed-out job out of recovery until its finalize write lands", async () => {
		const jobId = "job-finalize-race";
		await insertPendingJob(3, WORKER_ID, jobId);
		const shortGracePool = new WorkerExecutionPoolService(30);
		shortGracePool.setRunnerId(RUNNER_ID);
		// The watchdog reads the pool the release is happening in.
		setWorkerRuntime(
			createMockWorkerRuntime({
				pool: {
					get totalRunningCount() {
						return shortGracePool.totalRunningCount;
					},
					getActiveJobIds: () => shortGracePool.getActiveJobIds(),
				},
			}),
		);

		const realFail = workerJobRepository.fail.bind(workerJobRepository);
		let failEntered = false;
		let releaseFail!: () => void;
		const failGate = new Promise<void>((resolve) => {
			releaseFail = resolve;
		});
		activeStubs.push(
			stubMethod(workerJobRepository, "fail", async (...args: Parameters<typeof realFail>) => {
				failEntered = true;
				await failGate;

				return await realFail(...args);
			}),
		);

		let releaseHandler!: () => void;
		const handlerGate = new Promise<void>((resolve) => {
			releaseHandler = resolve;
		});
		try {
			shortGracePool.start(
				makeDefinition(async () => {
					await handlerGate; // deliberately ignores the abort signal
					return { ok: true };
				}, 5),
				// The lease expires with the timeout, exactly as it does in production.
				await claimJob(WORKER_ID, 5),
			);
			// The grace timer released the slot; the forced finalize is now blocked at its write.
			await waitFor(() => failEntered);

			// The lease is stored in whole seconds: move the clock past it before the sweep.
			setSystemTime(new Date(Date.now() + 2_000));
			// The row is still `running` with an expired lease: recovery must not claim it.
			const watchdog = new WorkerWatchdogService();
			watchdog.setRunnerId(RUNNER_ID);
			expect(await watchdog.recoverOrphaned()).toBe(0);

			releaseFail();
			await waitFor(async () => (await jobRow(jobId))?.status === "failed");
			expect(await jobRow(jobId)).toMatchObject({ status: "failed", error: "Execution timed out and did not stop after the grace period" });
		} finally {
			releaseFail();
			releaseHandler();
			await shortGracePool.drain();
		}
	});
});

describe("worker execution pool: restart-capped failures", () => {
	test("records the failed run and notifies administrators when a restart-capped job runs out of restarts", async () => {
		const trickplay = "trickplay-generate";
		const jobId = "job-restart-capped";
		await seedAdmin();
		await insertPendingJob(1, trickplay, jobId);

		pool.start(makeDefinition(abortableHandler, 10_000, trickplay), await claimJob(trickplay));
		pool.cancelAll();
		await pool.drain();

		expect(await scheduleRow(trickplay)).toMatchObject({ lastStatus: "failed", lastError: "Requeued by shutdown after 1 of 1 attempts" });
		expect(await waitForNotifications()).toMatchObject([
			{
				type: "worker_failed",
				data: {
					workerId: trickplay,
					code: "worker.execution_abandoned",
					params: { reason: "shutdown" },
					jobType: trickplay,
					jobId,
					attempts: 1,
					labelKey: "notification.worker_failed",
				},
			},
		]);
	});
});

describe("worker execution pool: timeouts", () => {
	// Own worker id: admin failure notices are deduplicated process-wide by job and code.
	test("records the failed run and notifies administrators when a timed-out handler ignores its abort", async () => {
		const abandonedWorkerId = "abandoned-worker";
		await seedAdmin();
		await insertPendingJob(1, abandonedWorkerId);
		const shortGracePool = new WorkerExecutionPoolService(30);
		shortGracePool.setRunnerId(RUNNER_ID);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		try {
			shortGracePool.start(
				makeDefinition(
					async () => {
						await gate; // deliberately ignores the abort signal
						return { ok: true };
					},
					5,
					abandonedWorkerId,
				),
				await claimJob(abandonedWorkerId),
			);
			await waitFor(() => shortGracePool.totalRunningCount === 0);

			expect(await jobRow()).toMatchObject({ status: "failed", error: "Execution timed out and did not stop after the grace period" });
			const [schedule] = await db
				.client()
				.select()
				.from(schema.workerSchedules)
				.where(eq(schema.workerSchedules.workerId, abandonedWorkerId));
			expect(schedule).toMatchObject({ lastStatus: "failed" });
			expect(await waitForNotifications()).toMatchObject([{ data: { workerId: abandonedWorkerId } }]);
		} finally {
			release();
			await shortGracePool.drain();
		}
	});

	test("fails a timed-out job permanently once attempts are exhausted, and notifies administrators", async () => {
		const jobId = "job-timeout-permanent";
		await seedAdmin();
		await insertPendingJob(1, WORKER_ID, jobId);
		pool.start(makeDefinition(abortableHandler, 5), await claimJob());

		await pool.drain();

		expect(await jobRow(jobId)).toMatchObject({ status: "failed", error: TIMEOUT_MESSAGE });
		expect(await waitForNotifications()).toMatchObject([
			{
				data: {
					workerId: WORKER_ID,
					code: "worker.timed_out",
					params: { reason: "timeout" },
					jobType: WORKER_ID,
					jobId,
					attempts: 1,
					labelKey: "worker.timed_out",
				},
			},
		]);
	});
});

describe("worker execution pool: drain", () => {
	test("drain returns at its bound while a handler is still running, and waits for it afterwards", async () => {
		await insertPendingJob(3);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		pool.start(
			makeDefinition(async () => {
				await gate;

				return { ok: true };
			}),
			await claimJob(),
		);

		await pool.drain(20);
		expect(pool.totalRunningCount).toBe(1);

		release();
		await pool.drain();
		expect(await jobRow()).toMatchObject({ status: "completed" });
	});

	test("drains only the workers it was asked for, leaving another worker's execution running", async () => {
		const otherJobId = `${JOB_ID}-other`;
		await insertPendingJob(3, "drain-worker-other", otherJobId);
		let releaseOther!: () => void;
		const otherGate = new Promise<void>((resolve) => {
			releaseOther = resolve;
		});
		pool.start(
			makeDefinition(
				async () => {
					await otherGate;

					return { ok: true };
				},
				60_000,
				"drain-worker-other",
			),
			await claimJob("drain-worker-other"),
		);

		const started = performance.now();
		// No execution belongs to this worker: the drain must not wait for the other one.
		await pool.drain(5_000, ["drain-worker-none"]);
		expect(performance.now() - started).toBeLessThan(1_000);
		expect(pool.totalRunningCount).toBe(1);

		releaseOther();
		await pool.drain();
		expect(await jobRow(otherJobId)).toMatchObject({ status: "completed" });
	});
});

describe("worker execution pool: progress reporting", () => {
	// The broadcast frame is the client-visible effect of a progress write, so
	// counting frames per write is the invariant itself here, not a mock-call proxy.
	test("skips the write and the admin frame while the percent is unchanged, and still lands 100 inside the throttle window", async () => {
		const BASE = new Date("2026-01-01T00:00:00.000Z").getTime();
		setSystemTime(new Date(BASE));
		await insertPendingJob(3);
		const item = await claimJob();
		// Short coalescing window: the test observes the batched write without waiting a second.
		const progressPool = new WorkerExecutionPoolService(undefined, { progress: { flushWindowMs: 20 } });
		progressPool.setRunnerId(RUNNER_ID);
		let progressFrames = 0;
		activeStubs.push(
			stubMethod(realtimeService, "broadcastToAdmins", (event: string) => {
				if (event === "worker:progress") progressFrames++;
			}),
		);
		let percentAtHundred = -1;
		const handler: WorkerDefinition["handler"] = async ({ updateProgress }) => {
			setSystemTime(new Date(BASE));
			await updateProgress?.(42);
			setSystemTime(new Date(BASE + 100));
			await updateProgress?.(42);
			// A full throttle window later the percent is still 42: no second write.
			setSystemTime(new Date(BASE + 2_000));
			await updateProgress?.(42);
			setSystemTime(new Date(BASE + 3_100));
			await updateProgress?.(43);
			// 100 bypasses the throttle window.
			setSystemTime(new Date(BASE + 3_200));
			await updateProgress?.(100);
			// The report is batched: its row lands with the next flush, not on return.
			await waitFor(async () => (await jobRow())?.progressPercent === 100);
			percentAtHundred = (await jobRow())?.progressPercent ?? -1;

			return { ok: true };
		};

		// Two progress batches (the report pending when the drain starts, then the
		// final 100) plus the one terminal transaction: the reports coalesce.
		const { count } = await withTopLevelTransactionCount(async () => {
			progressPool.start(makeDefinition(handler, 60_000), item);
			await progressPool.drain();
		});

		expect(count).toBe(3);
		expect(progressFrames).toBe(3);
		expect(percentAtHundred).toBe(100);
		expect(await jobRow()).toMatchObject({ status: "completed", progressPercent: 100 });
	});
});

describe("worker execution pool: timer lifecycle", () => {
	// `hasRef()` is Bun's observable timer state: a ref'd timer keeps the process
	// alive until it fires or is cleared, so this is the invariant itself, not a
	// call count. The sentinel delays identify the pool's two timers among any
	// the runtime creates while the wrapper is installed.
	test("execution timeout and force-release grace timers are unref'd while a job is pending", async () => {
		const EXECUTION_TIMEOUT_MS = 61_000;
		const FORCE_RELEASE_GRACE_MS = 62_000;
		await insertPendingJob(3);
		const item = await claimJob();
		const timerPool = new WorkerExecutionPoolService(FORCE_RELEASE_GRACE_MS);
		timerPool.setRunnerId(RUNNER_ID);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const realSetTimeout = globalThis.setTimeout;
		const timers: Array<{ delay: number | undefined; timer: Timer }> = [];
		const stub = stubMethod(globalThis, "setTimeout", (...args: Parameters<typeof realSetTimeout>) => {
			const timer = realSetTimeout(...args);
			timers.push({ delay: args[1], timer });

			return timer;
		});

		try {
			timerPool.start(
				makeDefinition(async () => {
					await gate; // deliberately ignores the abort signal
					return { ok: true };
				}, EXECUTION_TIMEOUT_MS),
				item,
			);
			const timeoutTimers = timers.filter(({ delay }) => delay === EXECUTION_TIMEOUT_MS);
			expect(timeoutTimers).toHaveLength(1);
			expect(timeoutTimers[0]?.timer.hasRef()).toBe(false);

			expect(timerPool.cancel(JOB_ID)).toBe(true);
			const graceTimers = timers.filter(({ delay }) => delay === FORCE_RELEASE_GRACE_MS);
			expect(graceTimers).toHaveLength(1);
			expect(graceTimers[0]?.timer.hasRef()).toBe(false);
		} finally {
			stub.restore();
			release();
			await timerPool.drain();
		}
	});
});
