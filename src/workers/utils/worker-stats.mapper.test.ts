import { describe, expect, test } from "bun:test";
import type { WorkerItemSummary } from "@/repositories/workers/worker-jobs.types";
import type { WorkerOperation } from "@/repositories/workers/worker-operation.types";
import { toJobContract, toOperationContract } from "@/workers/utils/worker-stats.mapper";

const timestamp = new Date("2026-08-02T10:00:00.000Z");

const baseOperation: WorkerOperation = {
	id: "operation-1",
	type: "library-scanning",
	referenceType: "library",
	referenceId: "library-1",
	status: "running",
	cancelRequested: false,
	scanPhase: "enqueueing",
	totalFiles: 10,
	analyzedFiles: 10,
	changedFiles: 4,
	skippedFiles: 5,
	failedFiles: 1,
	totalItems: 10,
	pendingItems: 6,
	runningItems: 2,
	completedItems: 2,
	failedItems: 0,
	cancelledItems: 0,
	progressPercent: 20,
	etaMs: 1_000,
	error: null,
	startedAt: timestamp,
	completedAt: null,
	retentionUntil: null,
	createdAt: timestamp,
	updatedAt: timestamp,
};

const baseItem: WorkerItemSummary = {
	id: "task-2",
	workerId: "media-file-ingest",
	operationId: "operation-1",
	status: "pending",
	priority: 0,
	attempts: 0,
	maxAttempts: 3,
	backoffType: "exponential",
	backoffDelayMs: 1_000,
	dedupeKey: null,
	referenceType: null,
	referenceId: null,
	result: null,
	error: null,
	runAt: timestamp,
	leaseUntil: null,
	runnerId: null,
	claimToken: null,
	startedAt: null,
	completedAt: null,
	dependsOnJobId: null,
	progressPercent: null,
	createdAt: timestamp,
	updatedAt: timestamp,
};

/** A stored operation row; individual tests override one field. */
function storedOperation(overrides: Partial<WorkerOperation> = {}): WorkerOperation {
	return { ...baseOperation, ...overrides };
}

/** A stored job summary row; individual tests override one field. */
function storedJob(overrides: Partial<WorkerItemSummary> = {}): WorkerItemSummary {
	return { ...baseItem, ...overrides };
}

describe("worker operation contract mapping", () => {
	test("serializes operation timestamps as ISO strings and leaves out unset dates", () => {
		const operation = storedOperation();

		const contract = toOperationContract(operation);

		expect(contract).toMatchObject({
			id: "operation-1",
			scanPhase: "enqueueing",
			totalFiles: 10,
			analyzedFiles: 10,
			changedFiles: 4,
			skippedFiles: 5,
			failedFiles: 1,
			startedAt: "2026-08-02T10:00:00.000Z",
			createdAt: "2026-08-02T10:00:00.000Z",
		});
		// completedAt is null on the row; the contract leaves the key out instead of sending null.
		expect(contract).not.toHaveProperty("completedAt");
	});

	test("reports a stored exception message as a stable code, never the message", () => {
		const contract = toOperationContract(storedOperation({ error: "ffmpeg exited 1: /mnt/media/private title.mkv" }));

		expect(contract.error).toBe("worker.execution_failed");
	});

	test("keeps a stored catalogue code", () => {
		expect(toOperationContract(storedOperation({ error: "worker.cancelled" })).error).toBe("worker.cancelled");
	});
});

describe("worker item contract mapping", () => {
	const item = storedJob();

	test("exposes a stored prerequisite as the job's only dependency", () => {
		expect(toJobContract({ ...item, dependsOnJobId: "task-1" })).toMatchObject({
			id: "task-2",
			operationId: "operation-1",
			dependsOnTaskIds: ["task-1"],
		});
	});

	test("uses the supplied task ids when the row stores no prerequisite", () => {
		expect(toJobContract(item, ["task-0", "task-1"])).toMatchObject({ dependsOnTaskIds: ["task-0", "task-1"] });
	});

	test("reports a stored exception message as a stable code, never the message", () => {
		expect(toJobContract(storedJob({ error: "TypeError: cannot read properties of undefined" })).error).toBe("worker.execution_failed");
	});
});
