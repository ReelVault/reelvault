import { expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { purgeTerminalJobs, trimMany } from "./maintenance.writer";

const testDb = useTestDatabase();
const INSERT_CHUNK = 500;

async function insertTerminalJobs(workerId: string, count: number): Promise<void> {
	const rows = Array.from({ length: count }, (_, index) => ({
		id: `${workerId}-${String(index).padStart(5, "0")}`,
		workerId,
		data: "{}",
		status: "completed" as const,
		runAt: new Date(index * 1000),
		completedAt: new Date(index * 1000),
		createdAt: new Date(index * 1000),
	}));
	for (let start = 0; start < rows.length; start += INSERT_CHUNK) {
		await testDb
			.client()
			.insert(schema.workerJobs)
			.values(rows.slice(start, start + INSERT_CHUNK));
	}
}

function remainingIds(): string[] {
	return (testDb.sqlite().query("SELECT id FROM worker_jobs ORDER BY id").all() as Array<{ id: string }>).map((row) => row.id);
}

/** Counts rows left when the loop is first handed back; a 0 ms timer only runs at a real hand-back. */
function countAtHandBack(): Promise<number> {
	return new Promise((resolve) => {
		setTimeout(() => {
			resolve((testDb.sqlite().query("SELECT count(*) AS n FROM worker_jobs").get() as { n: number }).n);
		}, 0);
	});
}

test("trims a worker backlog page by page, keeping the newest N", async () => {
	await insertTerminalJobs("w-big", 1200);

	const handBackCount = countAtHandBack();
	const deleted = await trimMany("completed", new Map([["w-big", 100]]));
	const seenAtHandBack = await handBackCount;

	expect(deleted).toBe(1100);
	// More than the keep window was still stored at the first hand-back: the
	// trim no longer ranks and deletes the whole backlog in one statement.
	expect(seenAtHandBack).toBeGreaterThan(100);
	expect(remainingIds()).toEqual(Array.from({ length: 100 }, (_, index) => `w-big-${String(1100 + index).padStart(5, "0")}`));
});

test("purges terminal standalone jobs in bounded batches", async () => {
	await insertTerminalJobs("w-purge", 600);

	const handBackCount = countAtHandBack();
	const deleted = await purgeTerminalJobs({ status: "all_terminal" });
	const seenAtHandBack = await handBackCount;

	expect(deleted).toBe(600);
	// Rows were left at the first hand-back: the DELETE is no longer unbounded.
	expect(seenAtHandBack).toBeGreaterThan(0);
	expect(remainingIds()).toEqual([]);
});
