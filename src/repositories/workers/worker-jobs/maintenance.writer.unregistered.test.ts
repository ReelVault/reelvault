import { expect, test } from "bun:test";

import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { terminalizePendingForUnregisteredWorker } from "./maintenance.writer";

const testDb = useTestDatabase();

interface OperationRow {
	status: string;
	pending: number;
	running: number;
	failed: number;
}
interface JobRow {
	status: string;
	code: string | null;
}

test("fails only pending jobs of the unregistered worker and moves their operation counters", async () => {
	const db = testDb.sqlite();
	const now = Math.floor(Date.now() / 1000);
	db.run(
		"INSERT INTO worker_operations (id, type, status, cancel_requested, total_items, pending_items, running_items, completed_items, failed_items, cancelled_items, created_at, updated_at) VALUES ('op-1','test','running',0,3,2,1,0,0,0,?,?)",
		[now, now],
	);
	for (const id of ["job-1", "job-2"]) {
		db.run(
			"INSERT INTO worker_jobs (id, worker_id, operation_id, data, status, attempts, run_at, created_at, updated_at) VALUES (?, 'w-gone', 'op-1', '{}', 'pending', 2, ?, ?, ?)",
			[id, now, now, now],
		);
	}
	db.run(
		"INSERT INTO worker_jobs (id, worker_id, operation_id, data, status, run_at, created_at, updated_at) VALUES ('job-running', 'w-gone', 'op-1', '{}', 'running', ?, ?, ?)",
		[now, now, now],
	);
	db.run(
		"INSERT INTO worker_jobs (id, worker_id, data, status, run_at, created_at, updated_at) VALUES ('job-other', 'w-other', '{}', 'pending', ?, ?, ?)",
		[now, now, now],
	);

	const failed = await terminalizePendingForUnregisteredWorker("w-gone");

	expect(failed).toBe(2);
	const operation = db
		.query(
			"SELECT status, pending_items AS pending, running_items AS running, failed_items AS failed FROM worker_operations WHERE id = 'op-1'",
		)
		.get() as OperationRow;
	expect(operation).toEqual({ status: "running", pending: 0, running: 1, failed: 2 });
	const jobs = db
		.query("SELECT status, json_extract(result, '$.code') AS code FROM worker_jobs WHERE id IN ('job-1', 'job-2') ORDER BY id")
		.all() as JobRow[];
	expect(jobs).toEqual([
		{ status: "failed", code: "worker.unregistered" },
		{ status: "failed", code: "worker.unregistered" },
	]);
	const untouched = db.query("SELECT id, status FROM worker_jobs WHERE id IN ('job-running', 'job-other') ORDER BY id").all();
	expect(untouched).toEqual([
		{ id: "job-other", status: "pending" },
		{ id: "job-running", status: "running" },
	]);
});

test("terminalizes a multi-page backlog page by page and reconciles its operation counters", async () => {
	const db = testDb.sqlite();
	const now = Math.floor(Date.now() / 1000);
	db.run(
		"INSERT INTO worker_operations (id, type, status, cancel_requested, total_items, pending_items, running_items, completed_items, failed_items, cancelled_items, created_at, updated_at) VALUES ('op-big','test','pending',0,1200,1200,0,0,0,0,?,?)",
		[now, now],
	);
	const insert = db.prepare(
		"INSERT INTO worker_jobs (id, worker_id, operation_id, data, status, attempts, run_at, created_at, updated_at) VALUES (?, 'w-gone', 'op-big', '{}', 'pending', 0, ?, ?, ?)",
	);
	db.transaction(() => {
		for (let index = 0; index < 1200; index++) insert.run(`job-${String(index).padStart(4, "0")}`, now, now, now);
	})();

	// One bounded page per transaction: a 0 ms timer only runs between pages,
	// while pending jobs are still left. A single whole-backlog transaction
	// would finish before the timer ever runs.
	const pendingAtHandBack = new Promise<number>((resolve) => {
		setTimeout(() => {
			resolve((db.query("SELECT count(*) AS n FROM worker_jobs WHERE status = 'pending'").get() as { n: number }).n);
		}, 0);
	});
	const failed = await terminalizePendingForUnregisteredWorker("w-gone");
	const pendingSeen = await pendingAtHandBack;

	expect(failed).toBe(1200);
	expect(pendingSeen).toBeGreaterThan(0);
	expect(pendingSeen).toBeLessThan(1200);
	const operation = db
		.query("SELECT status, pending_items AS pending, failed_items AS failed FROM worker_operations WHERE id = 'op-big'")
		.get();
	expect(operation).toEqual({ status: "failed", pending: 0, failed: 1200 });
});
