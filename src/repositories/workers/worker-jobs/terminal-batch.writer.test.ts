import { describe, expect, spyOn, test } from "bun:test";
import { workerSchedulesRepository } from "@/repositories/workers/worker-schedules.repository";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { withTopLevelTransactionCount } from "../../../../tests/helpers/transaction-count.helper";
import type { ScheduleFold } from "./claims.writer";
import { type TerminalBatchEntry, terminalizeBatch } from "./terminal-batch.writer";

const { sqlite } = useTestDatabase();

const COMPLETION: ScheduleFold = {
	workerId: "w-1",
	execution: {
		status: "completed",
		startedAt: new Date("2026-01-01T00:00:00Z"),
		completedAt: new Date("2026-01-01T00:00:01Z"),
		durationMs: 1000,
	},
};

interface OperationCounters {
	total: number;
	pending: number;
	running: number;
	completed: number;
	failed: number;
	cancelled: number;
	status: string;
}

interface JobRow {
	id: string;
	status: string;
	result: string | null;
	runner_id: string | null;
	claim_token: string | null;
}

function seedFixtures(count: number): void {
	const now = Math.floor(Date.now() / 1000);
	sqlite().run(
		"INSERT INTO worker_operations (id, type, status, total_items, pending_items, running_items, created_at, updated_at) VALUES ('op-1','test','running',?,0,?,?,?)",
		[count, count, now, now],
	);
	sqlite().run(
		"INSERT INTO worker_schedules (id, worker_id, triggers, is_enabled, last_status, created_at, updated_at) VALUES ('schedule-1','w-1','[]',1,'failed',?,?)",
		[now, now],
	);
	for (let i = 0; i < count; i++) {
		sqlite().run(
			"INSERT INTO worker_jobs (id, worker_id, operation_id, data, status, run_at, claim_token, runner_id, created_at, updated_at) VALUES (?, 'w-1', 'op-1', '{}', 'running', ?, ?, 'runner-1', ?, ?)",
			[`job-${i}`, now, `token-${i}`, now, now],
		);
	}
}

function completions(count: number): TerminalBatchEntry[] {
	return Array.from(
		{ length: count },
		(_, index): TerminalBatchEntry => ({
			kind: "completed",
			id: `job-${index}`,
			operationId: "op-1",
			runnerId: "runner-1",
			claimToken: `token-${index}`,
			result: JSON.stringify({ index }),
			now: new Date("2026-01-01T00:00:01Z"),
			schedule: COMPLETION,
		}),
	);
}

function jobRow(id: string): JobRow {
	return sqlite().query("SELECT id, status, result, runner_id, claim_token FROM worker_jobs WHERE id = ?").get(id) as JobRow;
}

function operationCounters(): OperationCounters {
	return sqlite()
		.query(
			"SELECT total_items AS total, pending_items AS pending, running_items AS running, completed_items AS completed, failed_items AS failed, cancelled_items AS cancelled, status FROM worker_operations WHERE id = 'op-1'",
		)
		.get() as OperationCounters;
}

function scheduleStatus(): string {
	return (sqlite().query("SELECT last_status AS status FROM worker_schedules WHERE worker_id = 'w-1'").get() as { status: string }).status;
}

describe("worker terminal batch writer", () => {
	test("commits 100 completions with one transaction and one schedule savepoint", async () => {
		seedFixtures(100);
		const originalScheduleWrite = workerSchedulesRepository.updateExecution;
		const scheduleWrites = spyOn(workerSchedulesRepository, "updateExecution").mockImplementation(
			async (workerId, execution, tx) => await originalScheduleWrite(workerId, execution, tx),
		);
		let count: number;
		let scheduleWriteCount: number;
		try {
			({ count } = await withTopLevelTransactionCount(async () => {
				await terminalizeBatch(completions(100));
			}));
			scheduleWriteCount = scheduleWrites.mock.calls.length;
		} finally {
			scheduleWrites.mockRestore();
		}

		expect(scheduleWriteCount).toBe(1);
		expect(count).toBe(1);
		expect(jobRow("job-0")).toMatchObject({ id: "job-0", status: "completed", result: '{"index":0}', runner_id: null, claim_token: null });
		expect(jobRow("job-42")).toMatchObject({ id: "job-42", status: "completed", result: '{"index":42}' });
		expect(jobRow("job-99")).toMatchObject({ id: "job-99", status: "completed", result: '{"index":99}' });
		expect(operationCounters()).toEqual({
			total: 100,
			pending: 0,
			running: 0,
			completed: 100,
			failed: 0,
			cancelled: 0,
			status: "completed",
		});
		expect(scheduleStatus()).toBe("completed");
	});

	test("reports dependents cancelled by a failed batch entry after the transaction commits", async () => {
		seedFixtures(2);
		const now = Math.floor(Date.now() / 1000);
		sqlite().run(
			"INSERT INTO worker_jobs (id, worker_id, depends_on_job_id, data, status, run_at, created_at, updated_at) VALUES ('dependent-meta', 'metadata-refresh', 'job-0', '{}', 'pending', ?, ?, ?)",
			[now + 60, now, now],
		);
		const cancelled: Array<{ id: string; workerId: string }> = [];
		const entries: TerminalBatchEntry[] = [
			{
				kind: "failed",
				id: "job-0",
				operationId: "op-1",
				runnerId: "runner-1",
				claimToken: "token-0",
				error: "boom",
				now: new Date("2026-01-01T00:00:01Z"),
			},
			...completions(1).map((entry) => ({ ...entry, id: "job-1", claimToken: "token-1" })),
		];

		await terminalizeBatch(entries, (jobs) => {
			for (const job of jobs) cancelled.push({ id: job.id, workerId: job.workerId });
		});

		expect(jobRow("job-0")).toMatchObject({ status: "failed" });
		expect(jobRow("dependent-meta")).toMatchObject({ status: "cancelled" });
		expect(cancelled).toEqual([{ id: "dependent-meta", workerId: "metadata-refresh" }]);
	});

	test("falls back to per-job writes after a bad row rolls the batch back and returns the unpersisted entry", async () => {
		seedFixtures(100);
		sqlite().run(
			"CREATE TRIGGER reject_one_batch_job BEFORE UPDATE ON worker_jobs WHEN NEW.id = 'job-42' BEGIN SELECT RAISE(ABORT, 'forced batch failure'); END",
		);

		const failed = await terminalizeBatch(completions(100));

		expect(failed.map((entry) => entry.id)).toEqual(["job-42"]);

		expect(jobRow("job-42")).toMatchObject({ id: "job-42", status: "running", claim_token: "token-42" });
		expect(jobRow("job-0")).toMatchObject({ id: "job-0", status: "completed", result: '{"index":0}' });
		expect(jobRow("job-41")).toMatchObject({ id: "job-41", status: "completed", result: '{"index":41}' });
		expect(jobRow("job-43")).toMatchObject({ id: "job-43", status: "completed", result: '{"index":43}' });
		expect(jobRow("job-99")).toMatchObject({ id: "job-99", status: "completed", result: '{"index":99}' });
		expect(operationCounters()).toEqual({
			total: 100,
			pending: 0,
			running: 1,
			completed: 99,
			failed: 0,
			cancelled: 0,
			status: "running",
		});
	});
});
