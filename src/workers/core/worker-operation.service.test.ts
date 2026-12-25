import { describe, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { EnqueueManyOptions } from "@/repositories/workers/worker-jobs/intake.repository";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";

import { seededRandom } from "../../../tests/helpers/random.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { attachedToOperation, enqueueWithOperation } from "./worker-operation.service";
import { workerOperationsService } from "./worker-operations.service";

const db = useTestDatabase();
const WORKER_ID = "w-property";
const KEYS = ["key-a", "key-b", "key-c"];
const STEPS = ["enqueue", "duplicate", "failing", "cancel"] as const;

type Step = (typeof STEPS)[number];

function enqueueUnder(operationId: string, key: string, intakeOptions?: EnqueueManyOptions) {
	return workerJobRepository.enqueue(
		{
			id: Bun.randomUUIDv7(),
			workerId: WORKER_ID,
			operationId,
			dedupeKey: key,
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

/** Returns the change in the number of active operations; `activeKeys` is the script's own state. */
async function runStep(step: Step, key: string, activeKeys: Set<string>): Promise<-1 | 0 | 1> {
	if (step === "cancel") {
		if (!activeKeys.has(key)) return 0;
		const active = await workerJobRepository.findActiveByDedupeKey(WORKER_ID, key);
		if (!active?.operationId) return 0;
		await workerOperationsService.cancel(active.operationId);
		activeKeys.delete(key);

		return -1;
	}

	if (step === "failing") {
		const failure = new Error("scripted enqueue failure");
		await expect(
			enqueueWithOperation({ type: WORKER_ID }, async (operationId, intakeOptions) => {
				await enqueueUnder(operationId, key, intakeOptions);
				throw failure;
			}),
		).rejects.toBe(failure);

		return 0;
	}

	await enqueueWithOperation({ type: WORKER_ID }, (operationId, intakeOptions) => enqueueUnder(operationId, key, intakeOptions), {
		isAttached: attachedToOperation,
	});
	if (step === "enqueue") {
		activeKeys.add(key);

		return 1;
	}

	return 0;
}

async function readDbState(): Promise<{
	activeOperationCount: number;
	activeCountsByKey: number[];
	orphanJobs: Array<{ id: string }>;
}> {
	const operations = await db
		.client()
		.select({ id: schema.workerOperations.id, status: schema.workerOperations.status })
		.from(schema.workerOperations);
	const jobs = await db
		.client()
		.select({
			id: schema.workerJobs.id,
			workerId: schema.workerJobs.workerId,
			operationId: schema.workerJobs.operationId,
			dedupeKey: schema.workerJobs.dedupeKey,
			status: schema.workerJobs.status,
		})
		.from(schema.workerJobs);
	const operationIds = new Set(operations.map((row) => row.id));

	return {
		activeOperationCount: operations.filter((row) => row.status === "pending" || row.status === "running").length,
		activeCountsByKey: KEYS.map(
			(key) =>
				jobs.filter((row) => row.workerId === WORKER_ID && row.dedupeKey === key && (row.status === "pending" || row.status === "running"))
					.length,
		),
		orphanJobs: jobs.filter((row) => row.operationId !== null && !operationIds.has(row.operationId)),
	};
}

describe("enqueueWithOperation over scripted key sequences", () => {
	test("leaves at most one active operation per key and no job pointing at a removed operation", async () => {
		const random = seededRandom(0x574f524b);

		for (let caseIndex = 0; caseIndex < 100; caseIndex++) {
			// awaits: sequential — clear dependent jobs before their operations between cases
			await db.client().delete(schema.workerJobs);
			await db.client().delete(schema.workerOperations);

			const activeKeys = new Set<string>();
			let expectedActiveOperations = 0;
			for (let stepIndex = 0; stepIndex < 8; stepIndex++) {
				const key = KEYS[Math.floor(random() * KEYS.length)] ?? "key-a";
				const drawn = STEPS[Math.floor(random() * STEPS.length)] ?? "enqueue";
				let step: Step = drawn;
				if (step === "enqueue" && activeKeys.has(key)) step = "duplicate";
				else if (step === "duplicate" && !activeKeys.has(key)) step = "enqueue";

				expectedActiveOperations += await runStep(step, key, activeKeys);
				const state = await readDbState();
				expect(state.activeOperationCount).toBe(expectedActiveOperations);
				expect(state.activeCountsByKey).toEqual(KEYS.map((candidate) => (activeKeys.has(candidate) ? 1 : 0)));
				expect(state.orphanJobs).toEqual([]);
			}
		}
	});
});
