import { describe, expect, test } from "bun:test";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { withUpdateStatementCount } from "../../../../tests/helpers/transaction-count.helper";
import { claimNextBatch, complete, retry } from "./claims.writer";

const { sqlite } = useTestDatabase();
const WORKER_ID = "claim-worker";
const RUNNER_ID = "claim-runner";

interface Counters {
	total: number;
	pending: number;
	running: number;
	completed: number;
	cancelled: number;
	status: string;
}

function seedOperation(operationId: string, count: number, cancelRequested = false): void {
	const now = Math.floor(Date.now() / 1000);
	sqlite().run(
		"INSERT INTO worker_operations (id, type, status, total_items, pending_items, running_items, cancel_requested, created_at, updated_at) VALUES (?, 'test', 'pending', ?, ?, 0, ?, ?, ?)",
		[operationId, count, count, cancelRequested ? 1 : 0, now, now],
	);
}

function seedJobs(rows: ReadonlyArray<{ id: string; operationId?: string; dependsOn?: string; createdAt?: number }>): void {
	const now = Math.floor(Date.now() / 1000);
	for (const row of rows) {
		sqlite().run(
			"INSERT INTO worker_jobs (id, worker_id, operation_id, depends_on_job_id, data, status, run_at, created_at, updated_at) VALUES (?, ?, ?, ?, '{}', 'pending', ?, ?, ?)",
			[row.id, WORKER_ID, row.operationId ?? null, row.dependsOn ?? null, now, row.createdAt ?? now, now],
		);
	}
}

function jobStatus(id: string): string {
	return (sqlite().query("SELECT status FROM worker_jobs WHERE id = ?").get(id) as { status: string }).status;
}

function counters(operationId: string): Counters {
	return sqlite()
		.query(
			"SELECT total_items AS total, pending_items AS pending, running_items AS running, completed_items AS completed, cancelled_items AS cancelled, status FROM worker_operations WHERE id = ?",
		)
		.get(operationId) as Counters;
}

function claim(max: number, concurrency: number, claimTime: Date) {
	return claimNextBatch({ workerId: WORKER_ID, runnerId: RUNNER_ID, concurrency, timeoutMs: 60_000, now: claimTime }, max);
}

describe("set-based worker claims", () => {
	test("claims 100 jobs with one guarded UPDATE in candidate order with exact attempts and counters", async () => {
		seedOperation("op-claim", 100);
		seedJobs(Array.from({ length: 100 }, (_, index) => ({ id: `job-${index}`, operationId: "op-claim", createdAt: index })));
		const claimTime = new Date();

		const { result: claimed, count } = await withUpdateStatementCount(async () => await claim(100, 100, claimTime));

		// One UPDATE for the jobs and one for the operation's started counter.
		expect(count).toBe(2);
		expect(claimed.map((item) => item.id)).toEqual(Array.from({ length: 100 }, (_, index) => `job-${index}`));
		expect(claimed[0]).toMatchObject({ status: "running", attempts: 1, runnerId: RUNNER_ID });
		expect(claimed[0]?.claimToken).toBe(claimed[99]?.claimToken);
		expect(claimed[0]?.leaseUntil?.getTime()).toBe(Math.floor(claimTime.getTime() / 1000) * 1000 + 60_000);
		expect(
			(
				sqlite()
					.query(
						"SELECT count(*) AS n FROM worker_jobs WHERE status = 'running' AND attempts = 1 AND runner_id = ? AND claim_token IS NOT NULL",
					)
					.get(RUNNER_ID) as { n: number }
			).n,
		).toBe(100);
		expect(counters("op-claim")).toEqual({ total: 100, pending: 0, running: 100, completed: 0, cancelled: 0, status: "running" });
	});

	test("skips cancelled-operation and parent-pending candidates while claiming the rest", async () => {
		seedOperation("op-main", 3);
		seedOperation("op-cancelled", 1, true);
		seedJobs([
			{ id: "job-0", operationId: "op-main", createdAt: 10 },
			{ id: "job-2", operationId: "op-main", createdAt: 12 },
			{ id: "job-1", operationId: "op-main", dependsOn: "job-2", createdAt: 11 },
			{ id: "job-cancel", operationId: "op-cancelled", createdAt: 13 },
		]);
		const claimed = await claim(10, 10, new Date());

		expect(claimed.map((item) => item.id)).toEqual(["job-0", "job-2"]);
		expect(jobStatus("job-1")).toBe("pending");
		expect(jobStatus("job-cancel")).toBe("cancelled");
		expect(counters("op-main")).toEqual({ total: 3, pending: 1, running: 2, completed: 0, cancelled: 0, status: "running" });
		expect(counters("op-cancelled")).toEqual({ total: 1, pending: 0, running: 0, completed: 0, cancelled: 1, status: "cancelled" });
	});

	test("leaves no job claimable to a second poll", async () => {
		seedOperation("op-second", 4);
		seedJobs(Array.from({ length: 4 }, (_, index) => ({ id: `job-${index}`, operationId: "op-second" })));
		const now = new Date();

		const first = await claim(4, 4, now);
		const second = await claim(4, 4, now);

		expect(first.map((item) => item.id)).toEqual(["job-0", "job-1", "job-2", "job-3"]);
		expect(second).toEqual([]);
		expect(counters("op-second")).toEqual({ total: 4, pending: 0, running: 4, completed: 0, cancelled: 0, status: "running" });
	});

	test("refuses a stale batch token after its job is re-claimed", async () => {
		seedOperation("op-token", 2);
		seedJobs([
			{ id: "job-0", operationId: "op-token", createdAt: 10 },
			{ id: "job-1", operationId: "op-token", createdAt: 11 },
		]);
		const stale = await claim(2, 2, new Date());
		const sharedToken = stale[0]?.claimToken ?? "";
		expect(sharedToken).not.toBe("");

		await retry("job-0", RUNNER_ID, new Date(), "requeued", sharedToken);
		const reclaimed = await claim(2, 2, new Date());
		expect(reclaimed.map((item) => item.id)).toEqual(["job-0"]);
		const freshToken = reclaimed[0]?.claimToken ?? "";
		expect(freshToken).not.toBe(sharedToken);

		expect(await complete("job-0", RUNNER_ID, "{}", sharedToken)).toBe(false);
		expect(jobStatus("job-0")).toBe("running");
		expect(await complete("job-0", RUNNER_ID, "{}", freshToken)).toBe(true);
		expect(jobStatus("job-0")).toBe("completed");
		expect(counters("op-token")).toEqual({ total: 2, pending: 0, running: 1, completed: 1, cancelled: 0, status: "running" });
	});
});

describe("blocked candidate cancellation in claims", () => {
	test("cancels two blocked roots sharing a dependent once each with exact counters in one bulk pass", async () => {
		seedOperation("op-cancelled", 3, true);
		seedOperation("op-parent", 3);
		seedOperation("op-main", 1);
		seedJobs([
			{ id: "job-failed-parent", operationId: "op-parent", createdAt: 1 },
			{ id: "job-root-1", operationId: "op-cancelled", createdAt: 10 },
			{ id: "job-root-2", operationId: "op-parent", dependsOn: "job-failed-parent", createdAt: 11 },
			{ id: "job-middle", operationId: "op-cancelled", dependsOn: "job-root-1", createdAt: 12 },
			{ id: "job-shared", operationId: "op-cancelled", dependsOn: "job-middle", createdAt: 13 },
			{ id: "job-leaf", operationId: "op-parent", dependsOn: "job-root-2", createdAt: 14 },
			{ id: "job-runnable", operationId: "op-main", createdAt: 15 },
		]);
		const seededAt = Math.floor(Date.now() / 1000);
		sqlite().run("UPDATE worker_jobs SET status = 'failed', completed_at = ? WHERE id = 'job-failed-parent'", [seededAt]);
		sqlite().run("UPDATE worker_operations SET pending_items = 2, failed_items = 1 WHERE id = 'op-parent'");

		const { result: claimed, count } = await withUpdateStatementCount(async () => await claim(5, 5, new Date()));

		// One bulk root UPDATE, one cascade UPDATE, three operation-counter UPDATEs
		// (one cascade, two roots), the claim UPDATE and its started counter.
		expect(count).toBe(7);
		expect(claimed.map((item) => item.id)).toEqual(["job-runnable"]);
		for (const id of ["job-root-1", "job-root-2", "job-middle", "job-shared", "job-leaf"]) {
			expect(jobStatus(id)).toBe("cancelled");
		}
		const shared = sqlite()
			.query("SELECT completed_at AS completedAt, updated_at AS updatedAt FROM worker_jobs WHERE id = 'job-shared'")
			.get() as { completedAt: number | null; updatedAt: number };
		expect(shared.completedAt).toBe(shared.updatedAt);
		expect(counters("op-cancelled")).toEqual({ total: 3, pending: 0, running: 0, completed: 0, cancelled: 3, status: "cancelled" });
		expect(counters("op-parent")).toEqual({ total: 3, pending: 0, running: 0, completed: 0, cancelled: 2, status: "cancelled" });
		expect(counters("op-main")).toEqual({ total: 1, pending: 0, running: 1, completed: 0, cancelled: 0, status: "running" });
	});

	test("cancels a blocked subtree when no candidate is claimable", async () => {
		seedOperation("op-blocked-only", 3);
		seedJobs([
			{ id: "job-only-failed-parent", operationId: "op-blocked-only", createdAt: 1 },
			{ id: "job-only-root", operationId: "op-blocked-only", dependsOn: "job-only-failed-parent", createdAt: 2 },
			{ id: "job-only-dependent", operationId: "op-blocked-only", dependsOn: "job-only-root", createdAt: 3 },
		]);
		const seededAt = Math.floor(Date.now() / 1000);
		sqlite().run("UPDATE worker_jobs SET status = 'failed', completed_at = ? WHERE id = 'job-only-failed-parent'", [seededAt]);
		sqlite().run("UPDATE worker_operations SET pending_items = 2, failed_items = 1 WHERE id = 'op-blocked-only'");

		const claimed = await claim(5, 5, new Date());

		expect(claimed).toEqual([]);
		expect(jobStatus("job-only-root")).toBe("cancelled");
		expect(jobStatus("job-only-dependent")).toBe("cancelled");
		expect(counters("op-blocked-only")).toEqual({
			total: 3,
			pending: 0,
			running: 0,
			completed: 0,
			cancelled: 2,
			status: "cancelled",
		});
	});
});
