import { describe, expect, test } from "bun:test";

import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { withTopLevelTransactionCount, withUpdateStatementCount } from "../../../tests/helpers/transaction-count.helper";
import { waitFor } from "../../../tests/helpers/wait.helper";
import { WorkerProgressBatcher } from "./worker-progress.writer";

const { sqlite } = useTestDatabase();

function seedOperation(totalItems: number): void {
	const now = Math.floor(Date.now() / 1000);
	sqlite().run(
		"INSERT INTO worker_operations (id, type, status, total_items, pending_items, running_items, created_at, updated_at) VALUES ('op-1','test','running',?,0,?,?,?)",
		[totalItems, totalItems, now, now],
	);
}

function seedRunningJobs(count: number): void {
	const now = Math.floor(Date.now() / 1000);
	for (let i = 0; i < count; i++) {
		sqlite().run(
			"INSERT INTO worker_jobs (id, worker_id, operation_id, data, status, run_at, claim_token, runner_id, created_at, updated_at) VALUES (?, 'w-1', 'op-1', '{}', 'running', ?, ?, 'runner-1', ?, ?)",
			[`job-${i}`, now, `token-${i}`, now, now],
		);
	}
}

function jobProgressPercent(id: string): number | null {
	const row = sqlite().query("SELECT progress_percent AS progress FROM worker_jobs WHERE id = ?").get(id) as {
		progress: number | null;
	} | null;

	return row?.progress ?? null;
}

function operationProgressPercent(): number | null {
	const row = sqlite().query("SELECT progress_percent AS progress FROM worker_operations WHERE id = 'op-1'").get() as {
		progress: number | null;
	} | null;

	return row?.progress ?? null;
}

const ignoreError = (): void => undefined;

describe("worker progress batching", () => {
	test("writes the reports of many executions in one transaction", async () => {
		seedOperation(32);
		seedRunningJobs(32);
		const batcher = new WorkerProgressBatcher(ignoreError);

		const { count } = await withTopLevelTransactionCount(async () => {
			for (let i = 0; i < 32; i++) {
				batcher.enqueue({ id: `job-${i}`, claimToken: `token-${i}`, operationId: "op-1" }, 50);
			}
			await batcher.flush();
		});

		expect(count).toBe(1);
		expect(jobProgressPercent("job-0")).toBe(50);
		expect(jobProgressPercent("job-31")).toBe(50);
		expect(operationProgressPercent()).toBe(50);
	});

	test("keeps one write per job when it reports several times inside a window", async () => {
		seedOperation(1);
		seedRunningJobs(1);
		const batcher = new WorkerProgressBatcher(ignoreError);
		batcher.enqueue({ id: "job-0", claimToken: "token-0", operationId: "op-1" }, 10);
		batcher.enqueue({ id: "job-0", claimToken: "token-0", operationId: "op-1" }, 60);

		// One job update plus one operation update: the second report replaced the first.
		const { count } = await withUpdateStatementCount(async () => await batcher.flush());

		expect(count).toBe(2);
		expect(jobProgressPercent("job-0")).toBe(60);
		expect(operationProgressPercent()).toBe(60);
	});

	test("applies the batch in report order so the operation keeps the last percent", async () => {
		seedOperation(2);
		seedRunningJobs(2);
		const batcher = new WorkerProgressBatcher(ignoreError);
		batcher.enqueue({ id: "job-0", claimToken: "token-0", operationId: "op-1" }, 10);
		batcher.enqueue({ id: "job-1", claimToken: "token-1", operationId: "op-1" }, 90);

		await batcher.flush();

		expect(jobProgressPercent("job-0")).toBe(10);
		expect(jobProgressPercent("job-1")).toBe(90);
		expect(operationProgressPercent()).toBe(90);
	});

	test("keeps report order when a job reports again after another one", async () => {
		seedOperation(2);
		seedRunningJobs(2);
		const batcher = new WorkerProgressBatcher(ignoreError);
		batcher.enqueue({ id: "job-0", claimToken: "token-0", operationId: "op-1" }, 10);
		batcher.enqueue({ id: "job-1", claimToken: "token-1", operationId: "op-1" }, 90);
		batcher.enqueue({ id: "job-0", claimToken: "token-0", operationId: "op-1" }, 20);

		await batcher.flush();

		expect(jobProgressPercent("job-0")).toBe(20);
		expect(jobProgressPercent("job-1")).toBe(90);
		// The last report wins for the operation, exactly as three sequential writes would.
		expect(operationProgressPercent()).toBe(20);
	});

	test("a stale claim token writes neither the job nor the operation", async () => {
		seedOperation(1);
		seedRunningJobs(1);
		sqlite().run("UPDATE worker_operations SET progress_percent = 40 WHERE id = 'op-1'");
		const batcher = new WorkerProgressBatcher(ignoreError);

		batcher.enqueue({ id: "job-0", claimToken: "stale-token", operationId: "op-1" }, 90);
		await batcher.flush();

		expect(jobProgressPercent("job-0")).toBeNull();
		expect(operationProgressPercent()).toBe(40);
	});

	test("writes a report when the window elapses without an explicit flush", async () => {
		seedOperation(1);
		seedRunningJobs(1);
		const batcher = new WorkerProgressBatcher(ignoreError, { flushWindowMs: 5 });

		batcher.enqueue({ id: "job-0", claimToken: "token-0", operationId: "op-1" }, 25);
		await waitFor(() => jobProgressPercent("job-0") === 25);

		expect(operationProgressPercent()).toBe(25);
	});

	test("reports a failed batch instead of rejecting the flush", async () => {
		seedOperation(1);
		seedRunningJobs(1);
		sqlite().run("CREATE TRIGGER reject_progress BEFORE UPDATE ON worker_jobs BEGIN SELECT RAISE(ABORT, 'forced progress failure'); END");
		const failures: string[] = [];
		const batcher = new WorkerProgressBatcher((message) => failures.push(message));
		batcher.enqueue({ id: "job-0", claimToken: "token-0", operationId: "op-1" }, 30);

		await expect(batcher.flush()).resolves.toBeUndefined();

		expect(failures).toHaveLength(1);
		expect(batcher.pendingCount).toBe(0);
		expect(jobProgressPercent("job-0")).toBeNull();
	});
});
