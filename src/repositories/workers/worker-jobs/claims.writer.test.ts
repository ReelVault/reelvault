import { describe, expect, test } from "bun:test";

import { countStatements } from "../../../../tests/helpers/statement-count.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { withUpdateStatementCount } from "../../../../tests/helpers/transaction-count.helper";
import { cancelRunningWithSchedule, complete, postponePending, type ScheduleFold, updateProgressBatch } from "./claims.writer";

const { sqlite } = useTestDatabase();

interface OperationCounters {
	total: number;
	pending: number;
	running: number;
	completed: number;
	failed: number;
	cancelled: number;
	status: string;
}

const COMPLETION: ScheduleFold = {
	workerId: "w-1",
	execution: {
		status: "completed",
		startedAt: new Date("2026-01-01T00:00:00Z"),
		completedAt: new Date("2026-01-01T00:00:01Z"),
		durationMs: 1000,
	},
};

function seedOperation(totalItems: number, id = "op-1"): void {
	const now = Math.floor(Date.now() / 1000);
	sqlite().run(
		"INSERT INTO worker_operations (id, type, status, total_items, pending_items, running_items, created_at, updated_at) VALUES (?,'test','running',?,0,?,?,?)",
		[id, totalItems, totalItems, now, now],
	);
}

function seedRunningJobs(count: number, operationId = "op-1", prefix = "job"): void {
	const now = Math.floor(Date.now() / 1000);
	for (let i = 0; i < count; i++) {
		sqlite().run(
			"INSERT INTO worker_jobs (id, worker_id, operation_id, data, status, run_at, claim_token, runner_id, created_at, updated_at) VALUES (?, 'w-1', ?, '{}', 'running', ?, ?, 'runner-1', ?, ?)",
			[`${prefix}-${i}`, operationId, now, `token-${i}`, now, now],
		);
	}
}

function operationCounters(): OperationCounters {
	return sqlite()
		.query(
			"SELECT total_items AS total, pending_items AS pending, running_items AS running, completed_items AS completed, failed_items AS failed, cancelled_items AS cancelled, status FROM worker_operations WHERE id = 'op-1'",
		)
		.get() as OperationCounters;
}

function jobProgressPercent(id: string): number | null {
	const row = sqlite().query("SELECT progress_percent AS progress FROM worker_jobs WHERE id = ?").get(id) as {
		progress: number | null;
	} | null;

	return row?.progress ?? null;
}

function operationProgressPercent(id = "op-1"): number | null {
	const row = sqlite().query("SELECT progress_percent AS progress FROM worker_operations WHERE id = ?").get(id) as {
		progress: number | null;
	} | null;

	return row?.progress ?? null;
}

describe("progress writes", () => {
	test("a stale claim token writes neither the job nor the operation progress", async () => {
		seedOperation(2);
		seedRunningJobs(2);
		sqlite().run("UPDATE worker_operations SET progress_percent = 40 WHERE id = 'op-1'");

		await updateProgressBatch([{ id: "job-0", progressPercent: 90, claimToken: "stale-token", operationId: "op-1" }]);

		expect(jobProgressPercent("job-0")).toBeNull();
		expect(operationProgressPercent()).toBe(40);

		await updateProgressBatch([{ id: "job-0", progressPercent: 75, claimToken: "token-0", operationId: "op-1" }]);

		expect(jobProgressPercent("job-0")).toBe(75);
		expect(operationProgressPercent()).toBe(75);
	});

	test("writes one operation progress per operation for a 32-entry batch and keeps the last percent", async () => {
		seedOperation(16, "op-1");
		seedOperation(16, "op-2");
		seedRunningJobs(16, "op-1", "job-a");
		seedRunningJobs(16, "op-2", "job-b");
		// Entries interleave the two operations and descend, so the observable operation
		// percent is each operation's LAST entry, never its maximum.
		const entries = Array.from({ length: 32 }, (_, index) => {
			const operationId = index % 2 === 0 ? "op-1" : "op-2";
			const jobIndex = Math.floor(index / 2);

			return {
				id: `${operationId === "op-1" ? "job-a" : "job-b"}-${jobIndex}`,
				progressPercent: 32 - index,
				claimToken: `token-${jobIndex}`,
				operationId,
			};
		});

		const { count } = await withUpdateStatementCount(async () => await updateProgressBatch(entries));

		// 32 job UPDATEs plus one operation UPDATE per operation; the per-entry form issued 32 more.
		expect(count).toBe(34);
		expect(operationProgressPercent("op-1")).toBe(2);
		expect(operationProgressPercent("op-2")).toBe(1);
		expect(jobProgressPercent("job-a-0")).toBe(32);
	});
});

describe("terminal job writes", () => {
	test("keeps exact operation counters across 100 completions of one operation", async () => {
		seedOperation(100);
		seedRunningJobs(100);

		for (let i = 0; i < 100; i++) {
			await complete(`job-${i}`, "runner-1", "{}", `token-${i}`, COMPLETION);
		}

		expect(operationCounters()).toEqual({
			total: 100,
			pending: 0,
			running: 0,
			completed: 100,
			failed: 0,
			cancelled: 0,
			status: "completed",
		});
	});

	test("does not count a cancelled job twice when completions of its operation follow", async () => {
		seedOperation(100);
		seedRunningJobs(100);

		for (let i = 0; i < 50; i++) {
			await complete(`job-${i}`, "runner-1", "{}", `token-${i}`, COMPLETION);
		}

		const cancelled = await cancelRunningWithSchedule("job-50", "token-50", {
			workerId: "w-1",
			execution: { status: "cancelled", completedAt: new Date("2026-01-01T00:00:01Z"), durationMs: 1000 },
		});
		expect(cancelled).toBe(true);

		for (let i = 51; i < 100; i++) {
			await complete(`job-${i}`, "runner-1", "{}", `token-${i}`, COMPLETION);
		}

		expect(operationCounters()).toEqual({
			total: 100,
			pending: 0,
			running: 0,
			completed: 99,
			failed: 0,
			cancelled: 1,
			status: "cancelled",
		});
	});
});

function seedJob(id: string, options: { workerId?: string; status?: string; runAt?: number } = {}): void {
	const runAt = options.runAt ?? 0;
	sqlite().run("INSERT INTO worker_jobs (id, worker_id, data, status, run_at, created_at, updated_at) VALUES (?, ?, '{}', ?, ?, ?, ?)", [
		id,
		options.workerId ?? "w-pace",
		options.status ?? "pending",
		runAt,
		runAt,
		runAt,
	]);
}

function jobRunAt(id: string): number | null {
	const row = sqlite().query("SELECT run_at AS runAt FROM worker_jobs WHERE id = ?").get(id) as { runAt: number } | null;

	return row?.runAt ?? null;
}

describe("postponePending", () => {
	test("returns zero and moves nothing when no pending job of the worker is due", async () => {
		seedJob("future", { runAt: 20 });
		seedJob("other-worker", { workerId: "w-other", runAt: 0 });

		expect(await postponePending("w-pace", new Date(10_000))).toBe(0);
		expect(jobRunAt("future")).toBe(20);
		expect(jobRunAt("other-worker")).toBe(0);
	});

	test("returns the exact number of postponed rows and leaves future, running and foreign jobs in place", async () => {
		seedJob("due-1", { runAt: 0 });
		seedJob("due-2", { runAt: 0 });
		seedJob("due-3", { runAt: 0 });
		seedJob("future", { runAt: 20 });
		seedJob("running", { status: "running", runAt: 0 });
		seedJob("other-worker", { workerId: "w-other", runAt: 0 });

		expect(await postponePending("w-pace", new Date(10_000))).toBe(3);
		expect(["due-1", "due-2", "due-3"].map(jobRunAt)).toEqual([10, 10, 10]);
		expect(jobRunAt("future")).toBe(20);
		expect(jobRunAt("running")).toBe(0);
		expect(jobRunAt("other-worker")).toBe(0);
	});

	test("reads the driver's changes count instead of materializing returned rows", async () => {
		seedJob("due-1", { runAt: 0 });
		seedJob("due-2", { runAt: 0 });

		const { result, statements } = await countStatements(sqlite(), async () => await postponePending("w-pace", new Date(10_000)));

		expect(result).toBe(2);
		expect(statements).toHaveLength(1);
		expect(statements[0]?.toLowerCase()).not.toContain("returning");
	});
});
