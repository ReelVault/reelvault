import { describe, expect, test } from "bun:test";

import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { withUpdateStatementCount } from "../../../../tests/helpers/transaction-count.helper";
import { claimNextBatch, claimNextBatchMany, complete, retry } from "./claims.writer";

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

interface SeedJobRow {
	id: string;
	operationId?: string | undefined;
	dependsOn?: string;
	createdAt?: number;
	workerId?: string;
	status?: string;
	priority?: number;
	runAt?: number;
	leaseUntil?: number | null;
	attempts?: number;
	maxAttempts?: number;
	runnerId?: string | null;
	claimToken?: string | null;
}

function seedJobs(rows: readonly SeedJobRow[]): void {
	const now = Math.floor(Date.now() / 1000);
	for (const row of rows) {
		sqlite().run(
			"INSERT INTO worker_jobs (id, worker_id, operation_id, depends_on_job_id, data, status, priority, attempts, max_attempts, run_at, lease_until, runner_id, claim_token, created_at, updated_at) VALUES (?, ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			[
				row.id,
				row.workerId ?? WORKER_ID,
				row.operationId ?? null,
				row.dependsOn ?? null,
				row.status ?? "pending",
				row.priority ?? 0,
				row.attempts ?? 0,
				row.maxAttempts ?? 3,
				row.runAt ?? now,
				row.leaseUntil ?? null,
				row.runnerId ?? null,
				row.claimToken ?? null,
				row.createdAt ?? now,
				now,
			],
		);
	}
}

function seedRunningJobs(prefix: string, count: number, operationId: string | null): void {
	const now = Math.floor(Date.now() / 1000);
	seedJobs(
		Array.from({ length: count }, (_, index) => ({
			id: `${prefix}-${index}`,
			operationId: operationId ?? undefined,
			status: "running",
			attempts: 1,
			runAt: now - 100,
			leaseUntil: now + 3600,
			runnerId: "other-runner",
			claimToken: `${prefix}-token-${index}`,
			createdAt: now + index,
		})),
	);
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

	test("reports blocked candidates cancelled by the single-batch claim through its callback", async () => {
		seedOperation("op-single-callback", 1, true);
		seedJobs([{ id: "job-single-blocked", operationId: "op-single-callback", createdAt: 1 }]);
		const cancelled: Array<{ id: string; workerId: string }> = [];

		const claimed = await claimNextBatch(
			{ workerId: WORKER_ID, runnerId: RUNNER_ID, concurrency: 1, timeoutMs: 60_000, now: new Date() },
			1,
			(jobs) => {
				for (const job of jobs) cancelled.push({ id: job.id, workerId: job.workerId });
			},
		);

		expect(claimed).toEqual([]);
		expect(jobStatus("job-single-blocked")).toBe("cancelled");
		expect(cancelled).toEqual([{ id: "job-single-blocked", workerId: WORKER_ID }]);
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

describe("running-count claim limits", () => {
	test("claims nothing when the running count is at the concurrency limit", async () => {
		seedOperation("op-at-limit", 5);
		sqlite().run("UPDATE worker_operations SET pending_items = 3, running_items = 2 WHERE id = 'op-at-limit'");
		seedRunningJobs("run", 2, "op-at-limit");
		seedJobs([
			{ id: "pend-0", operationId: "op-at-limit", createdAt: 10 },
			{ id: "pend-1", operationId: "op-at-limit", createdAt: 11 },
			{ id: "pend-2", operationId: "op-at-limit", createdAt: 12 },
		]);

		const claimed = await claim(10, 2, new Date());

		expect(claimed).toEqual([]);
		expect(jobStatus("pend-0")).toBe("pending");
		expect(counters("op-at-limit")).toEqual({ total: 5, pending: 3, running: 2, completed: 0, cancelled: 0, status: "pending" });
	});

	test("claims nothing when the running count is over the concurrency limit", async () => {
		seedOperation("op-over-limit", 6);
		sqlite().run("UPDATE worker_operations SET pending_items = 3, running_items = 3 WHERE id = 'op-over-limit'");
		seedRunningJobs("run", 3, "op-over-limit");
		seedJobs([
			{ id: "pend-0", operationId: "op-over-limit", createdAt: 10 },
			{ id: "pend-1", operationId: "op-over-limit", createdAt: 11 },
			{ id: "pend-2", operationId: "op-over-limit", createdAt: 12 },
		]);

		const claimed = await claim(10, 2, new Date());

		expect(claimed).toEqual([]);
		expect(jobStatus("pend-0")).toBe("pending");
		expect(counters("op-over-limit")).toEqual({ total: 6, pending: 3, running: 3, completed: 0, cancelled: 0, status: "pending" });
	});

	test("claims exactly the slots left when running is one below the limit", async () => {
		seedOperation("op-one-below", 6);
		sqlite().run("UPDATE worker_operations SET pending_items = 5, running_items = 1 WHERE id = 'op-one-below'");
		seedRunningJobs("run", 1, "op-one-below");
		seedJobs(Array.from({ length: 5 }, (_, index) => ({ id: `pend-${index}`, operationId: "op-one-below", createdAt: 10 + index })));

		const claimed = await claim(10, 3, new Date());

		expect(claimed.map((item) => item.id)).toEqual(["pend-0", "pend-1"]);
		expect(jobStatus("pend-2")).toBe("pending");
		expect(counters("op-one-below")).toEqual({ total: 6, pending: 3, running: 3, completed: 0, cancelled: 0, status: "running" });
	});

	test("does not count another worker's running jobs against this worker's limit", async () => {
		seedOperation("op-other-worker", 2);
		const now = Math.floor(Date.now() / 1000);
		seedJobs([
			{
				id: "other-run-0",
				workerId: "other-worker",
				status: "running",
				attempts: 1,
				runAt: now - 100,
				leaseUntil: now + 3600,
				runnerId: "other-runner",
				claimToken: "other-token-0",
				createdAt: now,
			},
			{
				id: "other-run-1",
				workerId: "other-worker",
				status: "running",
				attempts: 1,
				runAt: now - 100,
				leaseUntil: now + 3600,
				runnerId: "other-runner",
				claimToken: "other-token-1",
				createdAt: now + 1,
			},
			{ id: "pend-0", operationId: "op-other-worker", createdAt: 10 },
			{ id: "pend-1", operationId: "op-other-worker", createdAt: 11 },
		]);

		const claimed = await claim(10, 2, new Date());

		expect(claimed.map((item) => item.id)).toEqual(["pend-0", "pend-1"]);
		expect(counters("op-other-worker")).toEqual({ total: 2, pending: 0, running: 2, completed: 0, cancelled: 0, status: "running" });
	});
});

describe("running-count claim limits after recovery", () => {
	test("recovers an expired lease before the running count limits the pass", async () => {
		seedOperation("op-expired", 3);
		sqlite().run("UPDATE worker_operations SET pending_items = 2, running_items = 1 WHERE id = 'op-expired'");
		const now = Math.floor(Date.now() / 1000);
		seedJobs([
			{
				id: "expired-0",
				operationId: "op-expired",
				status: "running",
				attempts: 1,
				maxAttempts: 3,
				runAt: now - 100,
				leaseUntil: now - 10,
				runnerId: "dead-runner",
				claimToken: "expired-token",
				createdAt: 1,
			},
			{ id: "pend-0", operationId: "op-expired", createdAt: 10 },
			{ id: "pend-1", operationId: "op-expired", createdAt: 11 },
		]);

		const claimed = await claim(10, 2, new Date());

		expect(claimed.map((item) => item.id)).toEqual(["expired-0", "pend-0"]);
		expect(claimed[0]).toMatchObject({ attempts: 2, runnerId: RUNNER_ID });
		expect(jobStatus("pend-1")).toBe("pending");
		expect(counters("op-expired")).toEqual({ total: 3, pending: 1, running: 2, completed: 0, cancelled: 0, status: "running" });
	});

	test("claims in priority order ahead of run time and creation order", async () => {
		seedOperation("op-priority", 4);
		const now = Math.floor(Date.now() / 1000);
		seedJobs([
			{ id: "job-low", operationId: "op-priority", priority: 5, runAt: now - 500, createdAt: 1 },
			{ id: "job-mid-late", operationId: "op-priority", priority: 0, runAt: now - 10, createdAt: 2 },
			{ id: "job-high", operationId: "op-priority", priority: -1, runAt: now - 100, createdAt: 3 },
			{ id: "job-mid-early", operationId: "op-priority", priority: 0, runAt: now - 100, createdAt: 9 },
		]);

		const claimed = await claim(10, 10, new Date());

		expect(claimed.map((item) => item.id)).toEqual(["job-high", "job-mid-early", "job-mid-late", "job-low"]);
		expect(counters("op-priority")).toEqual({ total: 4, pending: 0, running: 4, completed: 0, cancelled: 0, status: "running" });
	});

	test("claims nothing through the batch entry when no candidate is pending", async () => {
		seedOperation("op-no-candidates", 1);
		sqlite().run("UPDATE worker_operations SET pending_items = 0, running_items = 1 WHERE id = 'op-no-candidates'");
		seedRunningJobs("run", 1, "op-no-candidates");

		const batches = await claimNextBatchMany([
			{ input: { workerId: WORKER_ID, runnerId: RUNNER_ID, concurrency: 10, timeoutMs: 60_000, now: new Date() }, max: 10 },
		]);

		expect(batches).toEqual([[]]);
		expect(jobStatus("run-0")).toBe("running");
		expect(counters("op-no-candidates")).toEqual({ total: 1, pending: 0, running: 1, completed: 0, cancelled: 0, status: "pending" });
	});

	test("a cancelled head candidate does not consume the last running slot", async () => {
		seedOperation("op-slot-main", 4);
		seedOperation("op-slot-cancelled", 1, true);
		sqlite().run("UPDATE worker_operations SET pending_items = 3, running_items = 1 WHERE id = 'op-slot-main'");
		seedRunningJobs("run", 1, "op-slot-main");
		seedJobs([
			{ id: "job-cancel-head", operationId: "op-slot-cancelled", createdAt: 10 },
			{ id: "pend-0", operationId: "op-slot-main", createdAt: 11 },
			{ id: "pend-1", operationId: "op-slot-main", createdAt: 12 },
			{ id: "pend-2", operationId: "op-slot-main", createdAt: 13 },
		]);

		const claimed = await claim(10, 2, new Date());

		expect(claimed.map((item) => item.id)).toEqual(["pend-0"]);
		expect(jobStatus("job-cancel-head")).toBe("cancelled");
		expect(counters("op-slot-main")).toEqual({ total: 4, pending: 2, running: 2, completed: 0, cancelled: 0, status: "running" });
		expect(counters("op-slot-cancelled")).toEqual({ total: 1, pending: 0, running: 0, completed: 0, cancelled: 1, status: "cancelled" });
	});
});
