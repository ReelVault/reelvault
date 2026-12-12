import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { workerJobRepository } from "./worker-jobs.repository";

/** Test database with statement counting enabled, for the poll-probe assertions. */
function useCountedTestDatabase() {
	let factory: DatabaseFactory | undefined;
	let tempDir = "";
	let spies: Array<{ mockRestore(): void }> = [];
	const current = (): DatabaseFactory => {
		if (!factory) throw new Error("The test database is only available inside a test");

		return factory;
	};

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-test-db-"));
		factory = new DatabaseFactory(join(tempDir, "test.sqlite"), { queryStats: true });
		factory.migrate();
		spies = [
			spyOn(databaseFactory, "getClient").mockImplementation((options) => current().getClient(options)),
			spyOn(databaseFactory, "transaction").mockImplementation((callback, options) => current().transaction(callback, options)),
		];
	});

	afterEach(() => {
		for (const spy of spies.splice(0)) spy.mockRestore();
		factory = undefined;
		removeTreeSync(tempDir);
	});

	return {
		client: () => current().getClient(),
		statements: () => current().getQueryStats().queryCount,
		reset: () => current().resetQueryStats(),
	};
}

const db = useCountedTestDatabase();

/** 2,000 epoch seconds: due rows run at 1,500, future rows at 3,000. */
const NOW = new Date(2_000_000);

async function insertJob(id: string, workerId: string, status: string, runAtSeconds: number): Promise<void> {
	await db
		.client()
		.run(
			sql`INSERT INTO worker_jobs (id, worker_id, status, operation_id, data, run_at, created_at, updated_at) VALUES (${id}, ${workerId}, ${status}, NULL, '{}', ${runAtSeconds}, ${runAtSeconds}, ${runAtSeconds})`,
		);
}

test("returns due pending workers in registered order, without duplicates", async () => {
	await insertJob("job-b", "w-b", "pending", 1_500);
	await insertJob("job-a", "w-a", "pending", 1_500);
	await insertJob("job-future", "w-future", "pending", 3_000);
	await insertJob("job-done", "w-done", "completed", 1_500);
	await insertJob("job-run", "w-run", "running", 1_500);

	const found = await workerJobRepository.findPendingWorkerIdsAmong(["w-b", "w-empty", "w-a", "w-b", "w-future", "w-done", "w-run"], NOW);

	expect(found).toEqual(["w-b", "w-a"]);
});

test("probes the whole registered worker set in one statement", async () => {
	await insertJob("job-a", "w-a", "pending", 1_500);

	const workerIds = ["w-a", ...Array.from({ length: 23 }, (_, index) => `w-empty-${index}`)];
	db.reset();
	const found = await workerJobRepository.findPendingWorkerIdsAmong(workerIds, NOW);

	expect(found).toEqual(["w-a"]);
	expect(db.statements()).toBe(1);
});

test("with no registered workers returns nothing and runs no statement", async () => {
	db.reset();

	expect(await workerJobRepository.findPendingWorkerIdsAmong([], NOW)).toEqual([]);
	expect(db.statements()).toBe(0);
});
