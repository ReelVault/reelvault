import { describe, expect, test } from "bun:test";

import { realtimeService } from "@/modules/realtime/realtime.service";
import type { EnqueueManyOptions } from "@/repositories/workers/worker-jobs/intake.repository";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { enqueueWithOperation } from "./worker-operation.service";
import { workerOperationsService } from "./worker-operations.service";

// Operations and jobs are written to the migrated test database; nothing here is stubbed.
useTestDatabase();

/** Inserts one pending job under the operation, as a batch enqueue does before it fails. */
function insertJob(operationId: string, intakeOptions?: EnqueueManyOptions) {
	return workerJobRepository.enqueue(
		{
			id: Bun.randomUUIDv7(),
			workerId: "w-enqueue",
			operationId,
			data: "{}",
			priority: 0,
			maxAttempts: 1,
			backoffType: "exponential",
			backoffDelayMs: 1_000,
			runAt: new Date(),
		},
		intakeOptions,
	);
}

describe("enqueueWithOperation failure cleanup", () => {
	test("cancels partially inserted jobs and removes the created operation when the enqueue fails", async () => {
		const failure = new Error("batch insert failed midway");
		let operationId = "";
		let jobId = "";

		await expect(
			enqueueWithOperation({ type: "test-worker" }, async (id, intakeOptions) => {
				operationId = id;
				jobId = (await insertJob(id, intakeOptions)).id;

				throw failure;
			}),
		).rejects.toBe(failure);

		expect(await workerOperationRepository.findById(operationId)).toBeUndefined();
		expect(await workerJobRepository.findItem(jobId)).toMatchObject({ status: "cancelled" });
	});

	test("keeps a caller-supplied operation and its jobs untouched when the enqueue fails", async () => {
		const failure = new Error("nope");
		const operation = await workerOperationsService.create({ type: "test-worker" });
		let jobId = "";

		await expect(
			enqueueWithOperation(
				{ type: "test-worker" },
				async (id) => {
					jobId = (await insertJob(id)).id;

					throw failure;
				},
				{ operationId: operation.id },
			),
		).rejects.toBe(failure);

		expect(await workerOperationRepository.findById(operation.id)).toMatchObject({ id: operation.id, type: "test-worker" });
		expect(await workerJobRepository.findItem(jobId)).toMatchObject({ status: "pending" });
	});

	test("returns the enqueue result with its operation id and keeps the operation on success", async () => {
		const { operationId, result } = await enqueueWithOperation({ type: "test-worker" }, async (id, intakeOptions) => {
			await insertJob(id, intakeOptions);

			return "queued-job";
		});

		expect(result).toBe("queued-job");
		expect(await workerOperationRepository.findById(operationId)).toMatchObject({ id: operationId, type: "test-worker" });
	});

	test("does not commit the operation before its first job", async () => {
		let visibleDuringEnqueue: unknown;
		const { operationId } = await enqueueWithOperation({ type: "test-worker" }, async (id, intakeOptions) => {
			// The row rides the intake transaction, so a read before that
			// transaction starts must not see it (the old insert committed first).
			visibleDuringEnqueue = await workerOperationRepository.findById(id);
			await insertJob(id, intakeOptions);
		});

		expect(visibleDuringEnqueue).toBeUndefined();
		expect(await workerOperationRepository.findById(operationId)).toMatchObject({ id: operationId, type: "test-worker" });
	});

	test("announces a created operation to administrators once its row exists", async () => {
		const frames: Array<{ event: string; payload: { operationId: string; type: string; status: string } }> = [];
		const stub = stubMethod(
			realtimeService,
			"broadcastToAdmins",
			(event: string, payload: { operationId: string; type: string; status: string }) => {
				frames.push({ event, payload });
			},
		);

		try {
			const { operationId } = await enqueueWithOperation({ type: "test-worker" }, async (id, intakeOptions) => {
				await insertJob(id, intakeOptions);
			});

			expect(await workerOperationRepository.findById(operationId)).toMatchObject({
				id: operationId,
				type: "test-worker",
				status: "pending",
			});
			expect(frames).toEqual([{ event: "worker:operation:created", payload: { operationId, type: "test-worker", status: "pending" } }]);
		} finally {
			stub.restore();
		}
	});

	test("removes a fresh operation whose enqueue deduped onto another one", async () => {
		const winner = await workerOperationsService.create({ type: "test-worker" });

		const { operationId, result } = await enqueueWithOperation({ type: "test-worker" }, async () => winner.id, {
			isAttached: (result, operationId) => result === operationId,
		});

		expect(result).toBe(winner.id);
		expect(await workerOperationRepository.findById(operationId)).toBeUndefined();
		expect(await workerOperationRepository.findById(winner.id)).toMatchObject({ id: winner.id, type: "test-worker" });
	});
});
