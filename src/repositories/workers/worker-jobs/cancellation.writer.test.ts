import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import type { CancelledClaimJob } from "@/repositories/workers/worker-jobs.types";

import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { CANCEL_PENDING_CHUNK_SIZE, cancelAllPending, cancelAllRunning, cancelPendingByOperation } from "./cancellation.writer";

const testDb = useTestDatabase();
const CHUNK = CANCEL_PENDING_CHUNK_SIZE;

const nowSec = (): number => Math.floor(Date.now() / 1000);

function seedOperation(db: Database, id: string, pending: number): void {
	const now = nowSec();
	db.run(
		"INSERT INTO worker_operations (id, type, status, cancel_requested, total_items, pending_items, running_items, completed_items, failed_items, cancelled_items, created_at, updated_at) VALUES (?, 'test', 'running', 0, ?, ?, 0, 0, 0, 0, ?, ?)",
		[id, pending, pending, now, now],
	);
}

function seedPendingJobs(db: Database, rows: ReadonlyArray<{ id: string; operationId?: string; dependsOn?: string }>): void {
	const now = nowSec();
	const insert = db.prepare(
		"INSERT INTO worker_jobs (id, worker_id, operation_id, depends_on_job_id, data, status, run_at, created_at, updated_at) VALUES (?, 'w-1', ?, ?, '{}', 'pending', ?, ?, ?)",
	);
	db.run("BEGIN");
	for (const row of rows) insert.run(row.id, row.operationId ?? null, row.dependsOn ?? null, now, now, now);
	db.run("COMMIT");
}

function operationCounters(db: Database, id: string): { status: string; pending: number; cancelled: number } {
	return db.query("SELECT status, pending_items AS pending, cancelled_items AS cancelled FROM worker_operations WHERE id = ?").get(id) as {
		status: string;
		pending: number;
		cancelled: number;
	};
}

function pendingRows(db: Database, operationId?: string): number {
	const query = operationId
		? db.query("SELECT COUNT(*) AS count FROM worker_jobs WHERE operation_id = ? AND status = 'pending'")
		: db.query("SELECT COUNT(*) AS count FROM worker_jobs WHERE status = 'pending'");
	const row = (operationId ? query.get(operationId) : query.get()) as { count: number };

	return row.count;
}

/**
 * Runs `work` with a 0 ms timer pending: the timer is a macrotask, so it only
 * runs if the loop was handed back before the promise resolves its continuation.
 */
async function withPendingTimer<T>(work: () => Promise<T>): Promise<{ result: T; timerRan: boolean }> {
	let timerRan = false;
	const timer = setTimeout(() => {
		timerRan = true;
	}, 0);
	try {
		const result = await work();

		return { result, timerRan };
	} finally {
		clearTimeout(timer);
	}
}

describe("cancelAllPending", () => {
	test("cancels a backlog larger than one chunk in bounded, duplicate-free batches", async () => {
		const db = testDb.sqlite();
		const total = 2 * CHUNK + 201;
		const opACount = CHUNK + 200;
		seedOperation(db, "op-a", opACount);
		seedOperation(db, "op-b", total - opACount);

		const roots = Array.from({ length: total }, (_, index) => ({
			id: `job-${String(index).padStart(7, "0")}`,
			operationId: index < opACount ? "op-a" : "op-b",
		}));
		seedPendingJobs(db, roots);

		const batches: CancelledClaimJob[][] = [];
		const count = await cancelAllPending(undefined, (jobs) => batches.push(jobs));

		expect(count).toBe(total);
		expect(batches.map((batch) => batch.length)).toEqual([CHUNK, CHUNK, 201]);
		const reportedIds = batches.flat().map((job) => job.id);
		expect(new Set(reportedIds).size).toBe(total);

		expect(pendingRows(db)).toBe(0);
		expect(operationCounters(db, "op-a")).toEqual({ status: "cancelled", pending: 0, cancelled: opACount });
		expect(operationCounters(db, "op-b")).toEqual({ status: "cancelled", pending: 0, cancelled: total - opACount });
	});

	test("hands the loop back between chunks so a pending timer runs before the pass returns", async () => {
		const db = testDb.sqlite();
		seedOperation(db, "op-yield", CHUNK + 1);
		seedPendingJobs(
			db,
			Array.from({ length: CHUNK + 1 }, (_, index) => ({ id: `job-${String(index).padStart(7, "0")}`, operationId: "op-yield" })),
		);

		const { result, timerRan } = await withPendingTimer(async () => await cancelAllPending());

		// Two chunks with no timer work of their own: the 0 ms timer only runs if
		// the loop was actually handed back between them.
		expect(result).toBe(CHUNK + 1);
		expect(timerRan).toBe(true);
		expect(pendingRows(db, "op-yield")).toBe(0);
	});

	test("stops at the backlog snapshotted at the start instead of chasing rows enqueued mid-pass", async () => {
		const db = testDb.sqlite();
		seedOperation(db, "op-cap", CHUNK);
		seedPendingJobs(
			db,
			Array.from({ length: CHUNK }, (_, index) => ({ id: `job-${String(index).padStart(7, "0")}`, operationId: "op-cap" })),
		);

		let inserted = false;
		const count = await cancelAllPending(undefined, () => {
			if (inserted) return;
			inserted = true;
			seedPendingJobs(db, [{ id: "late-job", operationId: "op-cap" }]);
		});

		// The pass covers the backlog it read once: the row enqueued during it is
		// the next call's work, so a yielded loop cannot chase a moving target.
		expect(count).toBe(CHUNK);
		expect(pendingRows(db, "op-cap")).toBe(1);
	});

	test("a later chunk failing keeps the rows and counters of the chunks already committed", async () => {
		const db = testDb.sqlite();
		const total = 2 * CHUNK + 201;
		seedOperation(db, "op-partial", total);
		seedPendingJobs(
			db,
			Array.from({ length: total }, (_, index) => ({ id: `job-${String(index).padStart(7, "0")}`, operationId: "op-partial" })),
		);

		// Abort the first row of the second chunk whatever order rows come back in:
		// the probe table counts status updates and the reject trigger fires on the
		// one after the first committed chunk.
		db.run("CREATE TABLE cancel_probe (n INTEGER NOT NULL)");
		db.run("INSERT INTO cancel_probe VALUES (0)");
		db.run(
			`CREATE TRIGGER reject_cancel BEFORE UPDATE OF status ON worker_jobs WHEN (SELECT n FROM cancel_probe) = ${CHUNK} BEGIN SELECT RAISE(ABORT, 'forced cancel failure'); END`,
		);
		db.run("CREATE TRIGGER count_cancel AFTER UPDATE OF status ON worker_jobs BEGIN UPDATE cancel_probe SET n = n + 1; END");

		await expect(cancelAllPending()).rejects.toMatchObject({ cause: { code: "SQLITE_CONSTRAINT_TRIGGER" } });

		expect(operationCounters(db, "op-partial")).toEqual({ status: "running", pending: total - CHUNK, cancelled: CHUNK });
		expect(pendingRows(db, "op-partial")).toBe(total - CHUNK);
		const cancelled = db.query("SELECT COUNT(*) AS count FROM worker_jobs WHERE status = 'cancelled'").get() as { count: number };
		expect(cancelled.count).toBe(CHUNK);
	});
	test("counts a dependent cascaded by an earlier chunk, not just the rows its own chunk transitioned", async () => {
		const db = testDb.sqlite();
		seedOperation(db, "op-chain", CHUNK + 1);

		const parentId = `job-${String(0).padStart(7, "0")}`;
		const roots = Array.from({ length: CHUNK }, (_, index) => ({ id: `job-${String(index).padStart(7, "0")}`, operationId: "op-chain" }));
		// The 501st pending row depends on the first root: the first chunk cancels it
		// through the cascade, so a root-only count would report 500.
		seedPendingJobs(db, [...roots, { id: `job-${String(CHUNK).padStart(7, "0")}`, operationId: "op-chain", dependsOn: parentId }]);

		expect(await cancelAllPending()).toBe(CHUNK + 1);
		expect(pendingRows(db, "op-chain")).toBe(0);
		expect(operationCounters(db, "op-chain")).toEqual({ status: "cancelled", pending: 0, cancelled: CHUNK + 1 });
	});
});

describe("cancelPendingByOperation", () => {
	test("cancels only the named operation across chunks, cascading dependents of another operation exactly once", async () => {
		const db = testDb.sqlite();
		const targetRoots = CHUNK + 100;
		const otherRows = CHUNK;
		const dependents = Math.ceil(targetRoots / 10);
		// op-other holds its own pending rows plus the dependents of op-target roots.
		seedOperation(db, "op-target", targetRoots);
		seedOperation(db, "op-other", otherRows + dependents);

		const roots = Array.from({ length: targetRoots }, (_, index) => ({
			id: `job-${String(index).padStart(7, "0")}`,
			operationId: "op-target",
		}));
		const dependentRows = roots
			.filter((_, index) => index % 10 === 0)
			.map((root, index) => ({ id: `dependent-${String(index).padStart(7, "0")}`, operationId: "op-other", dependsOn: root.id }));
		const unrelated = Array.from({ length: otherRows }, (_, index) => ({
			id: `other-${String(index).padStart(7, "0")}`,
			operationId: "op-other",
		}));
		seedPendingJobs(db, [...roots, ...dependentRows, ...unrelated]);

		const count = await cancelPendingByOperation("op-target");

		// The count covers every job the pass cancelled, including the dependents
		// cascaded from op-other - the same set onCancelled reports.
		expect(count).toBe(targetRoots + dependents);
		expect(pendingRows(db, "op-target")).toBe(0);
		expect(pendingRows(db, "op-other")).toBe(otherRows);
		expect(operationCounters(db, "op-target")).toEqual({ status: "cancelled", pending: 0, cancelled: targetRoots });
		expect(operationCounters(db, "op-other")).toEqual({ status: "running", pending: otherRows, cancelled: dependents });
	});

	test("a dependent cancelled by an earlier chunk's cascade is not counted again as a root", async () => {
		const db = testDb.sqlite();
		seedOperation(db, "op-chain", CHUNK + 1);

		const roots = Array.from({ length: CHUNK }, (_, index) => ({ id: `job-${String(index).padStart(7, "0")}`, operationId: "op-chain" }));
		const parentId = `job-${String(0).padStart(7, "0")}`;
		const dependentId = `job-${String(CHUNK).padStart(7, "0")}`;
		seedPendingJobs(db, [...roots, { id: dependentId, operationId: "op-chain", dependsOn: parentId }]);

		const batches: CancelledClaimJob[][] = [];
		await cancelAllPending(undefined, (jobs) => batches.push(jobs));

		// The first chunk cascades the dependent, so the second chunk finds nothing
		// to claim and reports nothing (an unconditional callback would add an empty batch).
		expect(batches.every((batch) => batch.length > 0)).toBe(true);
		const reportedIds = batches.flat().map((job) => job.id);
		expect(reportedIds.length).toBe(CHUNK + 1);
		expect(new Set(reportedIds).size).toBe(CHUNK + 1);
		expect(operationCounters(db, "op-chain")).toEqual({ status: "cancelled", pending: 0, cancelled: CHUNK + 1 });
	});
});

describe("cancelAllRunning", () => {
	test("derives operation counters from the rows it actually cancelled", async () => {
		const db = testDb.sqlite();
		const now = Math.floor(Date.now() / 1000);
		db.run(
			"INSERT INTO worker_operations (id, type, status, cancel_requested, total_items, pending_items, running_items, completed_items, failed_items, cancelled_items, created_at, updated_at) VALUES ('op-1','test','running',1,2,0,2,0,0,0,?,?)",
			[now, now],
		);
		for (const id of ["job-1", "job-2"]) {
			db.run(
				"INSERT INTO worker_jobs (id, worker_id, operation_id, data, status, run_at, created_at, updated_at) VALUES (?, 'w-1', 'op-1', '{}', 'running', ?, ?, ?)",
				[id, now, now, now],
			);
		}

		const cancelled = await cancelAllRunning("w-1");

		expect(cancelled).toBe(2);
		const operation = db
			.query("SELECT status, running_items AS running, cancelled_items AS cancelled FROM worker_operations WHERE id = 'op-1'")
			.get() as { status: string; running: number; cancelled: number };
		expect(operation).toEqual({ status: "cancelled", running: 0, cancelled: 2 });

		const jobs = db.query("SELECT COUNT(*) AS count FROM worker_jobs WHERE status = 'cancelled'").get() as { count: number };
		expect(jobs.count).toBe(2);
	});
});
