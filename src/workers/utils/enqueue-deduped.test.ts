import { describe, expect, test } from "bun:test";

import type { EnqueueManyOptions } from "@/repositories/workers/worker-jobs/intake.repository";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";

import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { enqueueDeduped } from "./enqueue-deduped.utils";

// Active-task checks and the tracked operation both read the migrated test database.
useTestDatabase();

const WORKER_ID = "library-scan";
const DEDUPE_KEY = "lib-1:all";

function enqueueScanJob(operationId: string, intakeOptions?: EnqueueManyOptions) {
	return workerJobRepository.enqueue(
		{
			id: Bun.randomUUIDv7(),
			workerId: WORKER_ID,
			operationId,
			dedupeKey: DEDUPE_KEY,
			data: "{}",
			priority: 0,
			maxAttempts: 1,
			backoffType: "fixed",
			backoffDelayMs: 1_000,
			runAt: new Date(),
		},
		intakeOptions,
	);
}

/** Seeds a pending job for the dedupe key under its own operation, as an earlier scan trigger left it. */
async function seedActiveScan(operationId: string): Promise<void> {
	await workerOperationRepository.create({ id: operationId, type: "library-scanning" });
	await enqueueScanJob(operationId);
}

describe("enqueueDeduped", () => {
	test("reports a dedupe hit through onDeduped and enqueues nothing", async () => {
		await seedActiveScan("op-active");
		const deduped: string[] = [];
		const enqueued: string[] = [];

		const result = await enqueueDeduped({
			targets: [{ workerId: WORKER_ID, dedupeKey: DEDUPE_KEY }],
			type: "library-scanning",
			reference: { type: "library", id: "lib-1" },
			label: "library scan",
			enqueue: (operationId) => {
				enqueued.push(operationId);

				return Promise.resolve({ operationId });
			},
			onDeduped: (operationId) => {
				deduped.push(operationId);
			},
		});

		expect(result).toEqual({ success: true, operationId: "op-active", status: "pending" });
		expect(deduped).toEqual(["op-active"]);
		expect(enqueued).toEqual([]);
	});

	test("opens a tracked operation and enqueues its task when no equivalent task is active", async () => {
		const deduped: string[] = [];

		const result = await enqueueDeduped({
			targets: [{ workerId: WORKER_ID, dedupeKey: DEDUPE_KEY }],
			type: "library-scanning",
			reference: { type: "library", id: "lib-1" },
			label: "library scan",
			enqueue: async (operationId, intakeOptions) => {
				const job = await enqueueScanJob(operationId, intakeOptions);

				return { operationId: job.operationId };
			},
			onDeduped: (operationId) => {
				deduped.push(operationId);
			},
		});

		expect(result.status).toBe("pending");
		expect(deduped).toEqual([]);
		expect(await workerOperationRepository.findById(result.operationId)).toMatchObject({
			type: "library-scanning",
			referenceId: "lib-1",
		});
		expect((await workerJobRepository.findByOperation(result.operationId, 5)).map((job) => job.dedupeKey)).toEqual([DEDUPE_KEY]);
	});
});

describe("enqueueDeduped repeated triggers", () => {
	test("enqueues once and reports the stored operation to the second trigger", async () => {
		const enqueued: string[] = [];
		const deduped: string[] = [];
		const options = {
			targets: [{ workerId: WORKER_ID, dedupeKey: DEDUPE_KEY }],
			type: "library-scanning",
			reference: { type: "library", id: "lib-1" },
			label: "library scan",
			enqueue: async (operationId: string, intakeOptions?: EnqueueManyOptions) => {
				enqueued.push(operationId);
				const job = await enqueueScanJob(operationId, intakeOptions);

				return { operationId: job.operationId };
			},
			onDeduped: (operationId: string) => {
				deduped.push(operationId);
			},
		};

		const first = await enqueueDeduped(options);
		const second = await enqueueDeduped(options);
		const jobs = await workerJobRepository.findByOperation(first.operationId, 5);

		expect(enqueued).toHaveLength(1);
		expect(jobs.map((job) => job.dedupeKey)).toEqual([DEDUPE_KEY]);
		expect(jobs[0]?.operationId ?? undefined).toBe(second.operationId);
		expect(second.status).toBe("pending");
		expect(deduped).toHaveLength(1);
		expect(jobs[0]?.operationId ?? undefined).toBe(deduped[0]);
	});

	test("reports the active operation to concurrent triggers without enqueueing", async () => {
		await seedActiveScan("op-active");
		const enqueued: string[] = [];
		const options = {
			targets: [{ workerId: WORKER_ID, dedupeKey: DEDUPE_KEY }],
			type: "library-scanning",
			reference: { type: "library", id: "lib-1" },
			label: "library scan",
			enqueue: (operationId: string) => {
				enqueued.push(operationId);

				return Promise.resolve({ operationId });
			},
		};

		const results = await Promise.all([enqueueDeduped(options), enqueueDeduped(options)]);

		expect(results).toEqual([
			{ success: true, operationId: "op-active", status: "pending" },
			{ success: true, operationId: "op-active", status: "pending" },
		]);
		expect(enqueued).toEqual([]);
	});
});
