import { describe, expect, test } from "bun:test";

import { serverConstants } from "@/config/server/server.constants";
import type { DatabaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";

import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { withTopLevelTransactionCount } from "../../../../tests/helpers/transaction-count.helper";
import { RETENTION_JOB_PAGE_SIZE } from "./retention.writer";
import { workerOperationRepository } from "./worker-operation.repository";

const testDb = useTestDatabase();

function insertOperation(
	db: DatabaseFactory["sqlite"],
	id: string,
	status: string,
	retentionSecondsFromNow: number | null,
	nowSeconds: number,
): void {
	db.run(
		"INSERT INTO worker_operations (id, type, status, cancel_requested, total_items, pending_items, running_items, completed_items, failed_items, cancelled_items, retention_until, created_at, updated_at) VALUES (?,?,?,0,0,0,0,0,0,0,?,?,?)",
		[id, "test", status, retentionSecondsFromNow === null ? null : nowSeconds + retentionSecondsFromNow, nowSeconds, nowSeconds],
	);
}

function existingIds(db: DatabaseFactory["sqlite"]): string[] {
	return db
		.query("SELECT id FROM worker_operations ORDER BY id")
		.all()
		.map((row) => (row as { id: string }).id);
}

describe("workerOperationRepository streaming slots", () => {
	function insertStreamOperation(
		db: DatabaseFactory["sqlite"],
		options: { status: string; cancelRequested: number; total: number; running: number; completed?: number; cancelled: number },
	): void {
		const now = Math.floor(Date.now() / 1000);
		db.run(
			"INSERT INTO worker_operations (id, type, status, cancel_requested, total_items, pending_items, running_items, completed_items, failed_items, cancelled_items, created_at, updated_at) VALUES ('op-stream','stream',?,?,?,0,?,?,0,?,?,?)",
			[options.status, options.cancelRequested, options.total, options.running, options.completed ?? 0, options.cancelled, now, now],
		);
	}

	test("a late attach does not resurrect a cancelled operation", async () => {
		const db = testDb.sqlite();
		insertStreamOperation(db, { status: "cancelled", cancelRequested: 1, total: 1, running: 1, cancelled: 0 });

		expect(await workerOperationRepository.markStreamAttached("op-stream")).toBe(false);

		const row = db.query("SELECT status, running_items AS running FROM worker_operations WHERE id = 'op-stream'").get() as {
			status: string;
			running: number;
		};
		expect(row).toEqual({ status: "cancelled", running: 1 });
	});

	test("a natural EOF keeps a cancelled operation cancelled", async () => {
		const db = testDb.sqlite();
		insertStreamOperation(db, { status: "cancelled", cancelRequested: 1, total: 1, running: 1, cancelled: 1 });

		await workerOperationRepository.completeStreamSlot("op-stream");

		const row = db.query("SELECT status, running_items AS running FROM worker_operations WHERE id = 'op-stream'").get() as {
			status: string;
			running: number;
		};
		expect(row).toEqual({ status: "cancelled", running: 0 });
	});

	test("an active operation with no remaining work completes on EOF", async () => {
		const db = testDb.sqlite();
		insertStreamOperation(db, { status: "running", cancelRequested: 0, total: 1, running: 1, completed: 1, cancelled: 0 });

		await workerOperationRepository.completeStreamSlot("op-stream");

		const row = db.query("SELECT status FROM worker_operations WHERE id = 'op-stream'").get() as { status: string };
		expect(row.status).toBe("completed");
	});

	test("an EOF on a zero-item operation neither completes it nor stamps it", async () => {
		const db = testDb.sqlite();
		insertStreamOperation(db, { status: "running", cancelRequested: 0, total: 0, running: 1, completed: 0, cancelled: 0 });

		await workerOperationRepository.completeStreamSlot("op-stream");

		const row = db
			.query("SELECT status, running_items AS running, completed_at AS completedAt FROM worker_operations WHERE id = 'op-stream'")
			.get() as {
			status: string;
			running: number;
			completedAt: number | null;
		};
		expect(row).toEqual({ status: "running", running: 0, completedAt: null });
	});

	test("an EOF on an operation whose cancellation was requested does not complete it", async () => {
		const db = testDb.sqlite();
		insertStreamOperation(db, { status: "running", cancelRequested: 1, total: 1, running: 1, completed: 1, cancelled: 0 });

		await workerOperationRepository.completeStreamSlot("op-stream");

		const row = db
			.query("SELECT status, running_items AS running, completed_at AS completedAt FROM worker_operations WHERE id = 'op-stream'")
			.get() as {
			status: string;
			running: number;
			completedAt: number | null;
		};
		expect(row).toEqual({ status: "running", running: 0, completedAt: null });
	});
});

describe("workerOperationRepository resume accounting", () => {
	test("counts and pages cancelled jobs, pre-sets the resumed total, and only a normal enqueue adds to it", async () => {
		const db = testDb.sqlite();
		const now = Math.floor(Date.now() / 1000);
		db.run(
			"INSERT INTO worker_operations (id, type, status, cancel_requested, total_items, pending_items, running_items, completed_items, failed_items, cancelled_items, created_at, updated_at) VALUES ('op-1','test','cancelled',1,3,0,0,0,0,3,?,?)",
			[now, now],
		);
		for (const id of ["c1", "c2", "c3"]) {
			db.run(
				"INSERT INTO worker_jobs (id, worker_id, operation_id, data, status, run_at, created_at, updated_at) VALUES (?, 'w-1', 'op-1', '{}', 'cancelled', ?, ?, ?)",
				[id, now, now, now],
			);
		}
		db.run(
			"INSERT INTO worker_jobs (id, worker_id, operation_id, data, status, run_at, created_at, updated_at) VALUES ('p1', 'w-1', 'op-1', '{}', 'pending', ?, ?, ?)",
			[now, now, now],
		);

		expect(await workerJobRepository.countCancelledByOperation("op-1")).toBe(3);

		const firstPage = await workerJobRepository.findCancelledByOperation("op-1", 2);
		expect(firstPage.map((item) => item.id)).toEqual(["c1", "c2"]);
		const secondPage = await workerJobRepository.findCancelledByOperation("op-1", 2, firstPage.at(-1)?.id);
		expect(secondPage.map((item) => item.id)).toEqual(["c3"]);

		await workerOperationRepository.markResumed("op-1", 3);

		const resumedRow = db
			.query(
				"SELECT status, total_items AS total, cancelled_items AS cancelled, retention_until AS retention FROM worker_operations WHERE id = 'op-1'",
			)
			.get() as { status: string; total: number; cancelled: number; retention: number | null };
		expect(resumedRow).toEqual({ status: "pending", total: 3, cancelled: 0, retention: null });

		// Resume re-inserts with `countOperationTotals: false` — the pre-set total stays.
		await workerJobRepository.enqueueMany(
			[
				{
					id: "n1",
					workerId: "w-1",
					operationId: "op-1",
					data: "{}",
					priority: 0,
					maxAttempts: 3,
					backoffType: "exponential",
					backoffDelayMs: 1000,
					runAt: new Date(),
				},
			],
			{ countOperationTotals: false },
		);
		expect((db.query("SELECT total_items AS total FROM worker_operations WHERE id = 'op-1'").get() as { total: number }).total).toBe(3);

		// The default still increments the operation total.
		await workerJobRepository.enqueueMany([
			{
				id: "n2",
				workerId: "w-1",
				operationId: "op-1",
				data: "{}",
				priority: 0,
				maxAttempts: 3,
				backoffType: "exponential",
				backoffDelayMs: 1000,
				runAt: new Date(),
			},
		]);
		expect((db.query("SELECT total_items AS total FROM worker_operations WHERE id = 'op-1'").get() as { total: number }).total).toBe(4);
	});
});

describe("workerOperationRepository operation jobs page", () => {
	test("reuses the polled total for the same filters and recounts when a filter changes", async () => {
		const db = testDb.sqlite();
		const now = Math.floor(Date.now() / 1000);
		insertOperation(db, "op-page", "running", null, now);
		for (const [id, data] of [
			["job-1", '{"tag":"alpha"}'],
			["job-2", '{"tag":"beta"}'],
		] as const) {
			db.run(
				"INSERT INTO worker_jobs (id, worker_id, operation_id, data, status, run_at, created_at, updated_at) VALUES (?, 'w-1', 'op-page', ?, 'pending', ?, ?, ?)",
				[id, data, now, now, now],
			);
		}

		const first = await workerOperationRepository.listItems("op-page");
		expect(first.total).toBe(2);

		// The admin page polls every few seconds: the fresh row must appear in the
		// page, while the total stays the cached one until the TTL expires.
		db.run(
			"INSERT INTO worker_jobs (id, worker_id, operation_id, data, status, run_at, created_at, updated_at) VALUES ('job-3', 'w-1', 'op-page', '{\"tag\":\"alpha\"}', 'pending', ?, ?, ?)",
			[now, now, now],
		);
		const second = await workerOperationRepository.listItems("op-page");
		expect(second.items).toHaveLength(3);
		expect(second.total).toBe(2);

		// A different filter is a different count, not the cached all-jobs total.
		const filtered = await workerOperationRepository.listItems("op-page", { status: "pending" });
		expect(filtered.total).toBe(3);

		// ... and the search term is part of that key too.
		const searched = await workerOperationRepository.listItems("op-page", { search: "beta" });
		expect(searched.total).toBe(1);
	});
});

describe("workerOperationRepository purge counts", () => {
	test("counts what a purge would delete, removes nothing, and the purge then deletes exactly that", async () => {
		const db = testDb.sqlite();
		const now = Math.floor(Date.now() / 1000);
		insertOperation(db, "op-done", "completed", null, now);
		insertOperation(db, "op-failed", "failed", null, now);
		insertOperation(db, "op-running", "running", null, now);
		const grouped: Array<{ id: string; operationId: string; status: string }> = [
			{ id: "job-1", operationId: "op-done", status: "completed" },
			{ id: "job-2", operationId: "op-done", status: "completed" },
			{ id: "job-3", operationId: "op-failed", status: "failed" },
		];
		for (const job of grouped) {
			db.run(
				"INSERT INTO worker_jobs (id, worker_id, operation_id, data, status, run_at, created_at, updated_at) VALUES (?, 'w-1', ?, '{}', ?, ?, ?, ?)",
				[job.id, job.operationId, job.status, now, now, now],
			);
		}

		await expect(workerOperationRepository.countTerminalOperations({ status: "all_terminal" })).resolves.toEqual({
			deletedOperationsCount: 2,
			deletedJobsCount: 3,
		});
		await expect(workerOperationRepository.countTerminalOperations({ status: "failed" })).resolves.toEqual({
			deletedOperationsCount: 1,
			deletedJobsCount: 1,
		});
		expect(existingIds(db)).toEqual(["op-done", "op-failed", "op-running"]);

		await expect(workerOperationRepository.purgeTerminalOperations({ status: "all_terminal" })).resolves.toEqual({
			deletedOperationsCount: 2,
			deletedJobsCount: 3,
		});
		expect(existingIds(db)).toEqual(["op-running"]);
	});
});

/**
 * Seeds `count` terminal operations (optionally with jobs) through raw prepared
 * statements: more than one chunk of the query chunk size, where the query
 * builder per row would dominate the test.
 */
function seedOperationBacklog(
	db: DatabaseFactory["sqlite"],
	count: number,
	options: { retentionSecondsFromNow: number | null; jobsPerOperation?: number; nowSeconds: number },
): void {
	const insertJob = db.prepare(
		"INSERT INTO worker_jobs (id, worker_id, operation_id, data, status, run_at, created_at, updated_at) VALUES (?, 'w-retention', ?, '{}', 'completed', 0, ?, ?)",
	);
	db.transaction(() => {
		for (let index = 0; index < count; index++) {
			const id = `op-${index}`;
			insertOperation(db, id, "completed", options.retentionSecondsFromNow, options.nowSeconds);
			for (let job = 0; job < (options.jobsPerOperation ?? 0); job++) {
				insertJob.run(`job-${index}-${job}`, id, options.nowSeconds, options.nowSeconds);
			}
		}
	})();
}

function rowCount(db: DatabaseFactory["sqlite"], table: "worker_operations" | "worker_jobs"): number {
	return (db.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
}

/**
 * Runs `work` counting its top-level transactions with a 0 ms timer pending:
 * the timer only runs if the loop is handed back between chunks.
 */
async function withPendingTimer<T>(work: () => Promise<T>): Promise<{ result: T; count: number; timerRan: boolean }> {
	let timerRan = false;
	const timer = setTimeout(() => {
		timerRan = true;
	}, 0);
	try {
		const { result, count } = await withTopLevelTransactionCount(work);

		return { result, count, timerRan };
	} finally {
		clearTimeout(timer);
	}
}

describe("workerOperationRepository retention", () => {
	test("stamps a multi-chunk terminal backlog in one bounded transaction per chunk", async () => {
		const db = testDb.sqlite();
		const now = Math.floor(Date.now() / 1000);
		const operationCount = serverConstants.database.queryChunkSize + 1;
		seedOperationBacklog(db, operationCount, { retentionSecondsFromNow: null, nowSeconds: now });

		const {
			result: stamped,
			count,
			timerRan,
		} = await withPendingTimer(async () => await workerOperationRepository.finalizeTerminalOperations(new Date(now * 1000)));

		expect(stamped).toBe(operationCount);
		// Two chunks, so two bounded transactions; the whole-backlog transaction is what this pins.
		expect(count).toBe(2);
		expect(timerRan).toBe(true);
		const unstamped = db.query("SELECT count(*) AS n FROM worker_operations WHERE retention_until IS NULL").get() as { n: number };
		expect(unstamped.n).toBe(0);
	});

	test("deletes a multi-chunk expired backlog with its jobs in one bounded transaction per chunk", async () => {
		const db = testDb.sqlite();
		const now = Math.floor(Date.now() / 1000);
		const operationCount = serverConstants.database.queryChunkSize + 1;
		const jobsPerOperation = 2;
		seedOperationBacklog(db, operationCount, { retentionSecondsFromNow: -86_400, jobsPerOperation, nowSeconds: now });

		const {
			result: deleted,
			count,
			timerRan,
		} = await withPendingTimer(async () => await workerOperationRepository.cleanupExpired(new Date(now * 1000)));

		expect(deleted).toBe(operationCount);
		expect(count).toBe(2);
		expect(timerRan).toBe(true);
		expect(rowCount(db, "worker_operations")).toBe(0);
		expect(rowCount(db, "worker_jobs")).toBe(0);
	});

	test("hands the loop back between job pages of one operation bigger than a page", async () => {
		const db = testDb.sqlite();
		const now = Math.floor(Date.now() / 1000);
		seedOperationBacklog(db, 1, { retentionSecondsFromNow: -86_400, jobsPerOperation: RETENTION_JOB_PAGE_SIZE + 1, nowSeconds: now });

		// The timer records whether the chunk was still open when it ran: the
		// operation row is only deleted after the last job page, so only a hand-back
		// inside the chunk lets the timer see it.
		let sawOpenChunk = false;
		const timer = setTimeout(() => {
			sawOpenChunk = db.query("SELECT 1 AS live FROM worker_operations WHERE id = 'op-0'").get() !== null;
		}, 0);
		const result = await workerOperationRepository.cleanupExpired(new Date(now * 1000));
		clearTimeout(timer);

		expect(result).toBe(1);
		expect(sawOpenChunk).toBe(true);
		expect(rowCount(db, "worker_jobs")).toBe(0);
	});

	test("hands the loop back between job pages of a terminal purge", async () => {
		const db = testDb.sqlite();
		const now = Math.floor(Date.now() / 1000);
		seedOperationBacklog(db, 1, { retentionSecondsFromNow: null, jobsPerOperation: RETENTION_JOB_PAGE_SIZE + 1, nowSeconds: now });

		// The operation row is deleted after its last job page: only a hand-back
		// between job pages lets the timer still see it. A single job DELETE runs
		// to completion before any timer can.
		const sawOperation = new Promise<boolean>((resolve) => {
			setTimeout(() => {
				resolve(db.query("SELECT 1 AS live FROM worker_operations WHERE id = 'op-0'").get() !== null);
			}, 0);
		});
		const result = await workerOperationRepository.purgeTerminalOperations({ status: "all_terminal" });
		const operationSeenAtHandBack = await sawOperation;

		expect(result).toEqual({ deletedOperationsCount: 1, deletedJobsCount: RETENTION_JOB_PAGE_SIZE + 1 });
		expect(operationSeenAtHandBack).toBe(true);
		expect(rowCount(db, "worker_jobs")).toBe(0);
	});

	test("keeps an operation resumed between two chunks with its jobs", async () => {
		const db = testDb.sqlite();
		const now = Math.floor(Date.now() / 1000);
		const originalChunkSize = serverConstants.database.queryChunkSize;
		// Two operations per chunk, so the third one is only deleted by the second chunk.
		serverConstants.database.queryChunkSize = 2;
		try {
			seedOperationBacklog(db, 3, { retentionSecondsFromNow: -86_400, jobsPerOperation: 2, nowSeconds: now });
			// The first chunk's job delete resumes the third operation: the resume
			// commits with chunk one, before chunk two runs.
			db.run(
				"CREATE TRIGGER resume_between_chunks AFTER DELETE ON worker_jobs WHEN old.operation_id = 'op-0' BEGIN UPDATE worker_operations SET status = 'pending', retention_until = NULL WHERE id = 'op-2'; END",
			);

			const deleted = await workerOperationRepository.cleanupExpired(new Date(now * 1000));

			expect(deleted).toBe(2);
			expect(existingIds(db)).toEqual(["op-2"]);
			expect(rowCount(db, "worker_jobs")).toBe(2);
		} finally {
			serverConstants.database.queryChunkSize = originalChunkSize;
		}
	});

	test("expired retention never removes pending or running operations", async () => {
		const db = testDb.sqlite();
		const now = Math.floor(Date.now() / 1000);
		insertOperation(db, "terminal-expired", "completed", -86_400, now);
		insertOperation(db, "pending-stale", "pending", -86_400, now);
		insertOperation(db, "running-stale", "running", -86_400, now);
		insertOperation(db, "terminal-fresh", "completed", 86_400, now);

		const deleted = await workerOperationRepository.cleanupExpired(new Date(now * 1000));

		expect(deleted).toBe(1);
		expect(existingIds(db)).toEqual(["pending-stale", "running-stale", "terminal-fresh"]);
	});

	test("resuming an operation clears its retention deadline", async () => {
		const db = testDb.sqlite();
		const now = Math.floor(Date.now() / 1000);
		insertOperation(db, "resumed", "cancelled", -86_400, now);

		await workerOperationRepository.markResumed("resumed");

		const row = db.query("SELECT status, retention_until AS retentionUntil FROM worker_operations WHERE id = 'resumed'").get() as {
			status: string;
			retentionUntil: number | null;
		};
		expect(row.status).toBe("pending");
		expect(row.retentionUntil).toBeNull();

		// The daily cleanup must not delete the operation that just resumed.
		expect(await workerOperationRepository.cleanupExpired(new Date(now * 1000))).toBe(0);
		expect(existingIds(db)).toEqual(["resumed"]);
	});
});
