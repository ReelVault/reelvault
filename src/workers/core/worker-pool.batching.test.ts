import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { WorkerDefinition } from "@reelvault/sdk/common";

import { type WorkerItem, workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";

import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { withTopLevelTransactionCount } from "../../../tests/helpers/transaction-count.helper";
import { waitFor } from "../../../tests/helpers/wait.helper";
import { WorkerExecutionPoolService } from "./worker-pool.service";

const { sqlite } = useTestDatabase();
const WORKER_ID = "batch-worker";
const RUNNER_ID = "batch-runner";
const LONG_FLUSH_WINDOW_MS = 60_000;

interface Counters {
	total: number;
	pending: number;
	running: number;
	completed: number;
	failed: number;
	cancelled: number;
	status: string;
}

let pool: WorkerExecutionPoolService;

beforeEach(() => {
	pool = new WorkerExecutionPoolService(10_000, { flushWindowMs: LONG_FLUSH_WINDOW_MS });
	pool.setRunnerId(RUNNER_ID);
});

afterEach(async () => {
	await pool.drain();
});

function seedOperation(operationId: string, count: number): void {
	const now = Math.floor(Date.now() / 1000);
	sqlite().run(
		"INSERT INTO worker_operations (id, type, status, total_items, pending_items, running_items, created_at, updated_at) VALUES (?, 'test', 'running', ?, ?, 0, ?, ?)",
		[operationId, count, count, now, now],
	);
	for (let i = 0; i < count; i++) {
		sqlite().run(
			"INSERT INTO worker_jobs (id, worker_id, operation_id, data, status, run_at, created_at, updated_at) VALUES (?, ?, ?, '{}', 'pending', ?, ?, ?)",
			[`job-${i}`, WORKER_ID, operationId, now, now, now],
		);
	}
}

async function claimJobs(count: number): Promise<WorkerItem[]> {
	const claimed = await workerJobRepository.claimNextBatch(
		{ workerId: WORKER_ID, runnerId: RUNNER_ID, concurrency: count, timeoutMs: 60_000, now: new Date() },
		count,
	);
	expect(claimed.length).toBe(count);

	return claimed;
}

function jobRow(id: string): { id: string; status: string; result: string | null } {
	return sqlite().query("SELECT id, status, result FROM worker_jobs WHERE id = ?").get(id) as {
		id: string;
		status: string;
		result: string | null;
	};
}

function reportedJobs(operationId: string): number {
	const row = sqlite()
		.query("SELECT count(*) AS reported FROM worker_jobs WHERE operation_id = ? AND progress_percent = 50")
		.get(operationId) as { reported: number };

	return row.reported;
}

function counters(operationId: string): Counters {
	return sqlite()
		.query(
			"SELECT total_items AS total, pending_items AS pending, running_items AS running, completed_items AS completed, failed_items AS failed, cancelled_items AS cancelled, status FROM worker_operations WHERE id = ?",
		)
		.get(operationId) as Counters;
}

function completingDefinition(): WorkerDefinition {
	return {
		id: WORKER_ID,
		handler: ({ taskId }) => ({ index: Number(taskId.slice(4)) }),
	};
}

const abortableHandler: WorkerDefinition["handler"] = async ({ signal }) =>
	await new Promise((_resolve, reject) => {
		signal.addEventListener("abort", () => reject(signal.reason));
	});

function abortableDefinition(): WorkerDefinition {
	return { id: WORKER_ID, timeoutMs: 10_000, handler: abortableHandler };
}

async function drainJobs(target: WorkerExecutionPoolService, jobs: readonly WorkerItem[], definition: WorkerDefinition): Promise<void> {
	for (const item of jobs) target.start(definition, item);
	await target.drain();
}

describe("worker execution pool: terminal batching", () => {
	test("drains 100 completions in at most ten terminal transactions with exact results and counters", async () => {
		seedOperation("op-batched", 100);
		const jobs = await claimJobs(100);
		const { count } = await withTopLevelTransactionCount(async () => {
			await drainJobs(pool, jobs, completingDefinition());
		});

		expect(count).toBeLessThanOrEqual(10);
		expect(jobRow("job-0")).toMatchObject({ status: "completed", result: '{"index":0}' });
		expect(jobRow("job-42")).toMatchObject({ status: "completed", result: '{"index":42}' });
		expect(jobRow("job-99")).toMatchObject({ status: "completed", result: '{"index":99}' });
		expect(counters("op-batched")).toEqual({
			total: 100,
			pending: 0,
			running: 0,
			completed: 100,
			failed: 0,
			cancelled: 0,
			status: "completed",
		});
	});

	test("reports the per-job baseline as 100 terminal transactions for the same drain", async () => {
		seedOperation("op-per-job", 100);
		const jobs = await claimJobs(100);
		const unbatched = new WorkerExecutionPoolService(10_000, { maxSize: 1, flushWindowMs: LONG_FLUSH_WINDOW_MS });
		unbatched.setRunnerId(RUNNER_ID);
		const { count } = await withTopLevelTransactionCount(async () => {
			await drainJobs(unbatched, jobs, completingDefinition());
		});

		expect(count).toBe(100);
		expect(counters("op-per-job")).toEqual({
			total: 100,
			pending: 0,
			running: 0,
			completed: 100,
			failed: 0,
			cancelled: 0,
			status: "completed",
		});
	});
});

describe("worker execution pool: progress batching", () => {
	/** Reports 50 once, then parks until the gate opens, so only progress writes happen in the window. */
	function reportingDefinition(gate: Promise<void>): WorkerDefinition {
		return {
			id: WORKER_ID,
			handler: async ({ updateProgress }) => {
				await updateProgress(50);
				await gate;

				return {};
			},
		};
	}

	function gatedPool(batching: { progress?: { flushWindowMs?: number; maxSize?: number } }): WorkerExecutionPoolService {
		const target = new WorkerExecutionPoolService(10_000, batching);
		target.setRunnerId(RUNNER_ID);

		return target;
	}

	async function countProgressTransactions(target: WorkerExecutionPoolService, jobs: readonly WorkerItem[], gate: Promise<void>) {
		return await withTopLevelTransactionCount(async () => {
			const definition = reportingDefinition(gate);
			for (const job of jobs) target.start(definition, job);
			await waitFor(() => reportedJobs("op-progress") === jobs.length);
		});
	}

	test("writes 32 executions' progress reports in at most three transactions", async () => {
		seedOperation("op-progress", 32);
		const jobs = await claimJobs(32);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const target = gatedPool({ progress: { flushWindowMs: 20 } });
		try {
			const { count } = await countProgressTransactions(target, jobs, gate);

			expect(count).toBeLessThanOrEqual(3);
		} finally {
			release();
			await target.drain();
		}
	});

	test("reports the per-report baseline as 32 transactions for the same burst", async () => {
		seedOperation("op-progress", 32);
		const jobs = await claimJobs(32);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const target = gatedPool({ progress: { flushWindowMs: LONG_FLUSH_WINDOW_MS, maxSize: 1 } });
		try {
			const { count } = await countProgressTransactions(target, jobs, gate);

			expect(count).toBe(32);
		} finally {
			release();
			await target.drain();
		}
	});

	test("commits the last progress report before its terminal outcome", async () => {
		seedOperation("op-progress", 1);
		const jobs = await claimJobs(1);
		sqlite().run(
			"CREATE TRIGGER require_progress_before_completion BEFORE UPDATE ON worker_jobs WHEN NEW.status = 'completed' BEGIN SELECT CASE WHEN (SELECT progress_percent FROM worker_jobs WHERE id = NEW.id) = 42 THEN 1 ELSE RAISE(ABORT, 'progress not committed') END; END",
		);
		const target = gatedPool({ progress: { flushWindowMs: LONG_FLUSH_WINDOW_MS } });
		target.start(
			{
				id: WORKER_ID,
				handler: async ({ updateProgress }) => {
					await updateProgress(42);

					return {};
				},
			},
			jobs[0] as WorkerItem,
		);
		await target.drain();

		// The terminal write itself sets progress 100; the trigger proved 42 was
		// committed first, and the completion landed instead of failing.
		expect(jobRow("job-0")).toMatchObject({ status: "completed" });
	});
});

describe("worker execution pool: unpersisted terminal outcomes", () => {
	test("keeps terminal outcomes pending after a failed batch and persists them on a later drain", async () => {
		seedOperation("op-retry-after-failure", 2);
		const jobs = await claimJobs(2);
		sqlite().run(
			"CREATE TRIGGER reject_completions_before_retry BEFORE UPDATE ON worker_jobs WHEN NEW.status = 'completed' BEGIN SELECT RAISE(ABORT, 'forced terminal failure'); END",
		);

		pool.start(completingDefinition(), jobs[0] as WorkerItem);
		pool.start(completingDefinition(), jobs[1] as WorkerItem);

		await expect(pool.drain()).rejects.toMatchObject({ category: "internal", code: "worker.terminal_flush_failed" });
		expect(jobRow("job-0")).toMatchObject({ status: "running" });
		expect(jobRow("job-1")).toMatchObject({ status: "running" });

		sqlite().run("DROP TRIGGER reject_completions_before_retry");
		await pool.drain();

		expect(jobRow("job-0")).toMatchObject({ status: "completed", result: '{"index":0}' });
		expect(jobRow("job-1")).toMatchObject({ status: "completed", result: '{"index":1}' });
		expect(counters("op-retry-after-failure")).toEqual({
			total: 2,
			pending: 0,
			running: 0,
			completed: 2,
			failed: 0,
			cancelled: 0,
			status: "completed",
		});
	});
});

describe("worker execution pool: batch flush boundaries", () => {
	test("commits pending completions before a cancellation writes its row", async () => {
		seedOperation("op-cancel", 3);
		const jobs = await claimJobs(3);
		sqlite().run(
			"CREATE TRIGGER require_completions_before_cancel BEFORE UPDATE ON worker_jobs WHEN NEW.status = 'cancelled' BEGIN SELECT CASE WHEN (SELECT count(*) FROM worker_jobs WHERE status = 'completed') = 2 THEN 1 ELSE RAISE(ABORT, 'completions not committed') END; END",
		);

		pool.start(completingDefinition(), jobs[0] as WorkerItem);
		pool.start(completingDefinition(), jobs[1] as WorkerItem);
		pool.start(abortableDefinition(), jobs[2] as WorkerItem);
		await waitFor(() => pool.totalRunningCount === 1);
		expect(pool.cancel(jobs[2]?.id ?? "")).toBe(true);
		// Let the aborted handler settle before drain can flush anything of its own.
		await waitFor(() => pool.totalRunningCount === 0);
		await pool.drain();

		expect(jobRow("job-0")).toMatchObject({ status: "completed", result: '{"index":0}' });
		expect(jobRow("job-1")).toMatchObject({ status: "completed", result: '{"index":1}' });
		expect(jobRow("job-2")).toMatchObject({ status: "cancelled" });
		expect(counters("op-cancel")).toEqual({
			total: 3,
			pending: 0,
			running: 0,
			completed: 2,
			failed: 0,
			cancelled: 1,
			status: "cancelled",
		});
	});

	test("commits pending outcomes when drain starts while a handler keeps the operation open", async () => {
		seedOperation("op-shutdown", 3);
		const jobs = await claimJobs(3);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});

		pool.start(completingDefinition(), jobs[0] as WorkerItem);
		pool.start(completingDefinition(), jobs[1] as WorkerItem);
		pool.start(
			{
				id: WORKER_ID,
				handler: async () => {
					await gate;

					return { ok: true };
				},
			},
			jobs[2] as WorkerItem,
		);
		await waitFor(() => pool.totalRunningCount === 1);
		expect(jobRow("job-0")).toMatchObject({ status: "running" });

		await pool.drain(20);

		expect(jobRow("job-0")).toMatchObject({ status: "completed", result: '{"index":0}' });
		expect(jobRow("job-1")).toMatchObject({ status: "completed", result: '{"index":1}' });
		expect(jobRow("job-2")).toMatchObject({ status: "running" });

		release();
		await pool.drain();
		expect(jobRow("job-2")).toMatchObject({ status: "completed", result: '{"ok":true}' });
		expect(counters("op-shutdown")).toEqual({
			total: 3,
			pending: 0,
			running: 0,
			completed: 3,
			failed: 0,
			cancelled: 0,
			status: "completed",
		});
	});
});
