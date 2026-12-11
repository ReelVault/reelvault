import { describe, expect, test } from "bun:test";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { cancelRunningWithSchedule, complete, type ScheduleFold, updateProgress } from "./claims.writer";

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

function operationProgressPercent(): number | null {
	const row = sqlite().query("SELECT progress_percent AS progress FROM worker_operations WHERE id = 'op-1'").get() as {
		progress: number | null;
	} | null;

	return row?.progress ?? null;
}

describe("progress writes", () => {
	test("a stale claim token writes neither the job nor the operation progress", async () => {
		seedOperation(2);
		seedRunningJobs(2);
		sqlite().run("UPDATE worker_operations SET progress_percent = 40 WHERE id = 'op-1'");

		await updateProgress("job-0", 90, "stale-token", "op-1");

		expect(jobProgressPercent("job-0")).toBeNull();
		expect(operationProgressPercent()).toBe(40);

		await updateProgress("job-0", 75, "token-0", "op-1");

		expect(jobProgressPercent("job-0")).toBe(75);
		expect(operationProgressPercent()).toBe(75);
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
