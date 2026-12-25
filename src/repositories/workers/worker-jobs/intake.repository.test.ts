import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sql } from "drizzle-orm";

import { DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { DatabaseQueryLogger } from "@/integrations/drizzle-orm/query-logger.logger";
import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";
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

function enqueueInput(id: string, operationId?: string, dedupeKey?: string, workerId = "w-intake") {
	return {
		id,
		workerId,
		operationId,
		dedupeKey,
		data: "{}",
		priority: 0,
		maxAttempts: 3,
		backoffType: "fixed" as const,
		backoffDelayMs: 0,
		runAt: new Date(0),
	};
}

/** The SQL and bound parameters Drizzle hands to the query logger while `fn` runs. */
async function captureStatements(fn: () => Promise<unknown>): Promise<Array<{ sql: string; params: unknown[] }>> {
	const statements: Array<{ sql: string; params: unknown[] }> = [];
	const spy = spyOn(DatabaseQueryLogger.prototype, "logQuery").mockImplementation((query, params) => {
		statements.push({ sql: query, params });
	});
	try {
		await fn();
	} finally {
		spy.mockRestore();
	}

	return statements;
}

async function insertActiveJob(id: string, workerId: string, dedupeKey: string): Promise<void> {
	await db
		.client()
		.run(
			sql`INSERT INTO worker_jobs (id, worker_id, status, operation_id, dedupe_key, data, run_at, created_at, updated_at) VALUES (${id}, ${workerId}, 'pending', NULL, ${dedupeKey}, '{}', 1500, 1500, 1500)`,
		);
}

/** A status placeholder (`status = ?` or `status in (?, ?)`) in rendered SQL. */
const STATUS_PLACEHOLDER = /status"?\s*(=|\bin\b)\s*\(?\s*\?/i;
/** An IN list on dedupe_key in rendered SQL. */
const DEDUPE_IN_LIST = /dedupe_key"?\s+in\s*\(/i;
/** A per-pair dedupe equality in rendered SQL. */
const DEDUPE_EQUALITY = /dedupe_key"?\s*=\s*\?/i;

describe("active-status predicate is inlined", () => {
	test("findActiveByDedupeKey binds only its two lookup keys", async () => {
		const [statement] = await captureStatements(() => workerJobRepository.findActiveByDedupeKey("w-a", "k1"));

		expect(statement?.sql).toContain("'pending'");
		expect(statement?.sql).toContain("'running'");
		// Mutation caught: back to inArray(status, ACTIVE_JOB_STATUSES) renders status placeholders.
		expect(statement?.sql).not.toMatch(STATUS_PLACEHOLDER);
		expect(statement?.params).toEqual(["w-a", "k1", 1]);
	});

	test("findActiveByWorkerAndDedupeKeys binds only the worker and its keys", async () => {
		const [statement] = await captureStatements(() => workerJobRepository.findActiveByWorkerAndDedupeKeys("w-a", ["k1", "k2"]));

		expect(statement?.sql).toContain("'pending'");
		expect(statement?.sql).toContain("'running'");
		// Mutation caught: back to inArray(status, ACTIVE_JOB_STATUSES) renders status placeholders.
		expect(statement?.sql).not.toMatch(STATUS_PLACEHOLDER);
		expect(statement?.params).toEqual(["w-a", "k1", "k2"]);
	});

	test("the dedupe fetch-back groups pairs per worker into an IN list", async () => {
		await insertActiveJob("active-a1", "w-a", "k1");
		await insertActiveJob("active-a3", "w-a", "k3");
		await insertActiveJob("active-b", "w-b", "k2");

		const statements = await captureStatements(() =>
			workerJobRepository.enqueueMany([
				enqueueInput("new-a1", undefined, "k1", "w-a"),
				enqueueInput("new-a3", undefined, "k3", "w-a"),
				enqueueInput("new-b", undefined, "k2", "w-b"),
			]),
		);
		const fetchBack = statements.find((statement) => statement.sql.includes(`"worker_jobs"."dedupe_key"`));

		expect(fetchBack?.sql).toContain("'pending'");
		expect(fetchBack?.sql).toContain("'running'");
		// Mutation caught: OR-of-pairs renders one `dedupe_key = ?` per pair instead of an IN list per worker.
		expect(fetchBack?.sql).toMatch(DEDUPE_IN_LIST);
		expect(fetchBack?.sql).not.toMatch(DEDUPE_EQUALITY);
		// Mutation caught: parameterized statuses insert "pending"/"running" after each worker's keys.
		expect(fetchBack?.params).toEqual(["w-a", "k1", "k3", "w-b", "k2"]);
	});

	test("fetches back every deduped pair at a size the OR-of-pairs tree cannot survive", async () => {
		// 1,005 pairs stay inside queryChunkSize (2,000), so the old form emitted one
		// statement whose 1,005-term OR exceeds SQLite's expression depth (max 1,000).
		const pairs = Array.from({ length: 1_005 }, (_, index) => ({ workerId: `w-${index % 2}`, dedupeKey: `key-${index}` }));
		for (const pair of pairs) await insertActiveJob(`active-${pair.dedupeKey}`, pair.workerId, pair.dedupeKey);

		const stored = await workerJobRepository.enqueueMany(
			pairs.map((pair) => enqueueInput(`new-${pair.dedupeKey}`, undefined, pair.dedupeKey, pair.workerId)),
		);

		expect(stored.map((row) => row.id).toSorted()).toEqual(pairs.map((pair) => `active-${pair.dedupeKey}`).toSorted());
	});
});

describe("enqueueMany caller-created operations", () => {
	test("stores a batch under a caller-created operation without re-reading it", async () => {
		await workerOperationRepository.create({ id: "op-known", type: "test" });

		db.reset();
		const stored = await workerJobRepository.enqueueMany([enqueueInput("job-1", "op-known"), enqueueInput("job-2", "op-known")], {
			knownOperationIds: ["op-known", "op-known"],
		});

		// One multi-row insert and one totals update: no operation read.
		expect(db.statements()).toBe(2);
		expect(stored.map((item) => item.id)).toEqual(["job-1", "job-2"]);
		expect(await workerJobRepository.findItem("job-1")).toMatchObject({ operationId: "op-known", status: "pending" });
		expect((await workerOperationRepository.findById("op-known"))?.totalItems).toBe(2);
	});

	test("rejects a batch whose unknown operation rides along with a caller-created one and inserts nothing", async () => {
		await workerOperationRepository.create({ id: "op-known", type: "test" });

		await expect(
			workerJobRepository.enqueueMany([enqueueInput("job-known", "op-known"), enqueueInput("job-unknown", "op-missing")], {
				knownOperationIds: ["op-known"],
			}),
		).rejects.toMatchObject({ category: "not_found", code: "worker.operation_not_found" });

		expect(await workerJobRepository.findItem("job-known")).toBeUndefined();
		expect(await workerJobRepository.findItem("job-unknown")).toBeUndefined();
	});

	test("rejects a cancelled caller-supplied operation riding along with a caller-created one and inserts nothing", async () => {
		await workerOperationRepository.create({ id: "op-known", type: "test" });
		await workerOperationRepository.create({ id: "op-cancelled", type: "test" });
		await workerOperationRepository.requestCancel("op-cancelled");

		await expect(
			workerJobRepository.enqueueMany([enqueueInput("job-known", "op-known"), enqueueInput("job-cancelled", "op-cancelled")], {
				knownOperationIds: ["op-known"],
			}),
		).rejects.toMatchObject({ category: "conflict", code: "worker.operation_cancelled" });

		expect(await workerJobRepository.findItem("job-known")).toBeUndefined();
		expect(await workerJobRepository.findItem("job-cancelled")).toBeUndefined();
	});

	test("refuses at claim a job enqueued under a caller-created operation cancelled in the gap", async () => {
		await workerOperationRepository.create({ id: "op-gap", type: "test" });
		await workerOperationRepository.requestCancel("op-gap");

		const [stored] = await workerJobRepository.enqueueMany([enqueueInput("job-gap", "op-gap")], { knownOperationIds: ["op-gap"] });
		expect(stored).toMatchObject({ operationId: "op-gap", status: "pending" });

		const claimed = await workerJobRepository.claimNextBatch(
			{ workerId: "w-intake", runnerId: "runner-gap", concurrency: 1, timeoutMs: 60_000, now: new Date() },
			1,
		);

		expect(claimed).toEqual([]);
		expect(await workerJobRepository.findItem("job-gap")).toMatchObject({ status: "cancelled" });
	});

	test("writes nothing for an empty batch that carries caller-created operations", async () => {
		db.reset();

		expect(await workerJobRepository.enqueueMany([], { knownOperationIds: ["op-known"] })).toEqual([]);
		expect(db.statements()).toBe(0);
	});

	test("inserts a handed operation in the batch transaction, so a failed batch leaves neither", async () => {
		await expect(
			workerJobRepository.enqueueMany([{ ...enqueueInput("job-rolled", "op-handed"), dependsOnJobId: "missing-parent" }], {
				createOperation: { id: "op-handed", type: "test" },
				knownOperationIds: ["op-handed"],
			}),
		).rejects.toMatchObject({ category: "not_found", code: "worker.dependency_not_found" });

		expect(await workerOperationRepository.findById("op-handed")).toBeUndefined();
		expect(await workerJobRepository.findItem("job-rolled")).toBeUndefined();
	});

	test("a repeated page under the same handed operation keeps one row", async () => {
		const createOperation = { id: "op-page", type: "test" };
		await workerJobRepository.enqueueMany([enqueueInput("job-page-1", "op-page")], {
			createOperation,
			knownOperationIds: ["op-page"],
		});
		await workerJobRepository.enqueueMany([enqueueInput("job-page-2", "op-page")], {
			createOperation,
			knownOperationIds: ["op-page"],
		});

		expect((await workerOperationRepository.findById("op-page"))?.totalItems).toBe(2);
	});
});
