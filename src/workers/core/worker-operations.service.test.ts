import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { WorkerDefinition } from "@reelvault/sdk";
import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";
import { metadataRefreshCoordinator } from "@/services/catalog/metadata/refresh/metadata-refresh.coordinator";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { createMockWorkerRuntime, restoreWorkerRuntime } from "../../../tests/helpers/worker-runtime.helper";
import { workerOperationsService } from "./worker-operations.service";
import { WorkerQueueService } from "./worker-queue.service";
import { setWorkerRuntime } from "./worker.runtime";

// Operations, jobs and the resumed queue run against the migrated test database. The pool (running
// worker threads) stays a no-op. Stubbed: the operation list in the stuck-operation test only. A
// listed operation that cancel refuses is a race between two reads, which the real tables cannot
// produce on demand, so the stub feeds the loop that stale row.
const db = useTestDatabase();
const INSERT_CHUNK = 500;
const definition: WorkerDefinition = { id: "w-1", handler: async () => undefined };
const childDefinition: WorkerDefinition = { id: "w-2", handler: async () => undefined };
const metadataRefreshDefinition: WorkerDefinition = { id: "metadata-refresh", handler: async () => undefined };
const activeStubs: Array<{ restore(): void }> = [];

beforeEach(() => {
	setWorkerRuntime({
		...createMockWorkerRuntime({
			registry: {
				get: (id: string) => [definition, childDefinition, metadataRefreshDefinition].find((entry) => entry.id === id),
			},
		}),
		queue: new WorkerQueueService(),
	});
});

afterEach(() => {
	for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
	restoreWorkerRuntime();
});

async function insertOperations(ids: string[], status: "pending" | "cancelled"): Promise<void> {
	for (let start = 0; start < ids.length; start += INSERT_CHUNK) {
		const rows = ids.slice(start, start + INSERT_CHUNK).map((id) => ({ id, type: "w-1", status }));
		await db.client().insert(schema.workerOperations).values(rows);
	}
}

async function insertCancelledJobs(operationId: string, count: number, workerId = "w-1"): Promise<void> {
	const rows = Array.from({ length: count }, (_, index) => ({
		id: `c-${String(index).padStart(5, "0")}`,
		workerId,
		operationId,
		data: "{}",
		status: "cancelled" as const,
		runAt: new Date(),
	}));
	for (let start = 0; start < rows.length; start += INSERT_CHUNK) {
		await db
			.client()
			.insert(schema.workerJobs)
			.values(rows.slice(start, start + INSERT_CHUNK));
	}
}

async function operationById(id: string) {
	const [operation] = await db.client().select().from(schema.workerOperations).where(eq(schema.workerOperations.id, id));

	return operation;
}

async function claimNext(workerId: string, runnerId: string) {
	const [item] = await workerJobRepository.claimNextBatch({ workerId, runnerId, concurrency: 1, timeoutMs: 60_000, now: new Date() }, 1);

	return item;
}

describe("worker operations cancelAll", () => {
	test("cancels every active operation, beyond the first 1000-row page", async () => {
		await insertOperations(
			Array.from({ length: 2500 }, (_, index) => `op-${index}`),
			"pending",
		);

		const count = await workerOperationsService.cancelAll();

		expect(count).toBe(2500);
		const rows = await db.client().select().from(schema.workerOperations);
		expect(rows.filter((row) => row.status !== "cancelled")).toEqual([]);
	});

	test("stops instead of spinning when the remaining operations cannot be cancelled", async () => {
		// The list reports an operation that no longer exists, so cancel refuses it and the loop must stop.
		activeStubs.push(
			// The stub yields to the event loop, so a loop that never stops fails on the test timeout instead of hanging the run.
			stubMethod(workerOperationRepository, "list", () =>
				Bun.sleep(0).then(() => ({ data: [{ id: "op-stuck", status: "pending" }], total: 1 })),
			),
		);

		expect(await workerOperationsService.cancelAll()).toBe(0);
	});
});

describe("worker operations cancel metadata refresh", () => {
	test("cancelling an operation drops the batch primed behind its metadata refresh job", async () => {
		const operation = await workerOperationsService.create({ type: "metadata-refresh" });
		const queue = new WorkerQueueService();
		await queue.enqueue("metadata-refresh", { metadataId: "m-op-cancel" }, { operationId: operation.id, dedupeKey: "m-op-cancel" });
		const runs: string[] = [];
		metadataRefreshCoordinator.prime(
			"m-op-cancel",
			"all",
			(scope) => {
				runs.push(`primed:${scope}`);
				return Promise.resolve();
			},
			"refresh",
		);

		expect(await workerOperationsService.cancel(operation.id)).toBe(true);
		const request = metadataRefreshCoordinator.request(
			"m-op-cancel",
			"images",
			(scope) => {
				runs.push(`refresh:${scope}`);
				return Promise.resolve(scope);
			},
			"refresh",
		);

		await expect(request).resolves.toBe("images");
		expect(runs).toEqual(["refresh:images"]);
	});
});

describe("worker operations resume", () => {
	test("resumes every cancelled page and pre-sets the operation total", async () => {
		await insertOperations(["op-resume"], "cancelled");
		await insertCancelledJobs("op-resume", 6000);

		const result = await workerOperationsService.resume("op-resume");

		expect(result).toEqual({ resumed: 6000 });
		// The total is set to the full count up front, and the re-enqueue inserts never count again.
		expect((await operationById("op-resume"))?.totalItems).toBe(6000);
		const pending = await db.client().select().from(schema.workerJobs).where(eq(schema.workerJobs.status, "pending"));
		expect(pending).toHaveLength(6000);
		expect(new Set(pending.map((job) => job.operationId))).toEqual(new Set(["op-resume"]));
	});

	test("hands the loop back between resume pages", async () => {
		await insertOperations(["op-yield"], "cancelled");
		await insertCancelledJobs("op-yield", 6000);

		// A 0 ms timer only runs when the loop is handed back: the count it sees
		// pins a yield between pages. Without one it runs only after the whole
		// resume, when every job is pending again.
		const handBackCount = new Promise<number>((resolve) => {
			setTimeout(() => {
				resolve((db.sqlite().query("SELECT count(*) AS n FROM worker_jobs WHERE status = 'pending'").get() as { n: number }).n);
			}, 0);
		});
		const result = await workerOperationsService.resume("op-yield");
		const pendingAtHandBack = await handBackCount;

		expect(result).toEqual({ resumed: 6000 });
		// Exactly one page re-enqueued at the first hand-back: the yield sits
		// between pages (the second page had not started yet).
		expect(pendingAtHandBack).toBe(5000);
	});

	test("refuses to resume an operation that is not cancelled", async () => {
		await insertOperations(["op-running"], "pending");

		await expect(workerOperationsService.resume("op-running")).rejects.toMatchObject({
			category: "validation",
			code: "worker.operation_not_cancelled",
		});
		expect((await operationById("op-running"))?.status).toBe("pending");
	});

	test("refuses to resume an operation without cancelled jobs", async () => {
		await insertOperations(["op-empty"], "cancelled");

		await expect(workerOperationsService.resume("op-empty")).rejects.toMatchObject({
			category: "validation",
			code: "worker.nothing_to_resume",
		});
		expect((await operationById("op-empty"))?.status).toBe("cancelled");
	});

	test("terminalizes the operation when every cancelled job belongs to a removed worker", async () => {
		await insertOperations(["op-gone"], "cancelled");
		await insertCancelledJobs("op-gone", 10, "w-gone");

		const result = await workerOperationsService.resume("op-gone");

		// Nothing could be re-enqueued: the total must shrink back to zero instead
		// of leaving the operation pending forever.
		expect(result).toEqual({ resumed: 0 });
		expect(await operationById("op-gone")).toMatchObject({ status: "cancelled", totalItems: 0, pendingItems: 0 });
	});
});

describe("worker operations resume dependencies", () => {
	test("relinks a resumed task to its re-enqueued parent and keeps it blocked until the parent completes", async () => {
		await insertOperations(["op-chain"], "cancelled");
		await db
			.client()
			.insert(schema.workerJobs)
			.values({ id: "c-parent", workerId: "w-1", operationId: "op-chain", data: "{}", status: "cancelled", runAt: new Date() });
		await db.client().insert(schema.workerJobs).values({
			id: "c-child",
			workerId: "w-2",
			operationId: "op-chain",
			data: "{}",
			status: "cancelled",
			dependsOnJobId: "c-parent",
			runAt: new Date(),
		});

		expect(await workerOperationsService.resume("op-chain")).toEqual({ resumed: 2 });

		const pending = await db.client().select().from(schema.workerJobs).where(eq(schema.workerJobs.status, "pending"));
		const parent = pending.find((job) => job.workerId === "w-1");
		const child = pending.find((job) => job.workerId === "w-2");
		expect(parent?.dependsOnJobId).toBeNull();
		expect(child?.dependsOnJobId).toBe(parent?.id);
		expect(child?.dependsOnJobId).not.toBe("c-parent");

		// The child's worker cannot claim it while the re-enqueued parent is still pending.
		expect(await claimNext("w-2", "runner-child")).toBeUndefined();

		const claimedParent = await claimNext("w-1", "runner-parent");
		expect(claimedParent?.id).toBe(parent?.id);
		// A running parent blocks the child just like a pending one.
		expect(await claimNext("w-2", "runner-child")).toBeUndefined();

		await workerJobRepository.complete(claimedParent?.id ?? "", "runner-parent", JSON.stringify({ ok: true }));

		const claimedChild = await claimNext("w-2", "runner-child");
		expect(claimedChild?.id).toBe(child?.id);
	});

	test("resumes a same-worker dependency chain in parent-first batches", async () => {
		await insertOperations(["op-same-worker"], "cancelled");
		await db
			.client()
			.insert(schema.workerJobs)
			.values({ id: "c-parent", workerId: "w-1", operationId: "op-same-worker", data: "{}", status: "cancelled", runAt: new Date() });
		await db.client().insert(schema.workerJobs).values({
			id: "c-child",
			workerId: "w-1",
			operationId: "op-same-worker",
			data: "{}",
			status: "cancelled",
			dependsOnJobId: "c-parent",
			runAt: new Date(),
		});

		// The child's dependency must be inserted before the child: one batch
		// carrying both would fail the dependency lookup against stored rows.
		expect(await workerOperationsService.resume("op-same-worker")).toEqual({ resumed: 2 });

		const pending = await db.client().select().from(schema.workerJobs).where(eq(schema.workerJobs.status, "pending"));
		const parent = pending.find((job) => job.dependsOnJobId === null);
		const child = pending.find((job) => job.dependsOnJobId !== null);
		expect(pending).toHaveLength(2);
		expect(parent?.id).not.toBe("c-parent");
		expect(child?.dependsOnJobId).toBe(parent?.id);
	});
});
