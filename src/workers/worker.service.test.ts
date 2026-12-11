import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { WorkerDefinition } from "@reelvault/sdk/common";
import { eq } from "drizzle-orm";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { WorkerItem } from "@/repositories/workers/worker-jobs/shared.types";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { useTestDatabase } from "../../tests/helpers/test-database.helper";
import { waitFor } from "../../tests/helpers/wait.helper";
import { workerService } from "./worker.service";

// The rescue caller runs against the real registry, pool and migrated test database. The pool's
// runner id is set to the claim's runner id so the guarded requeue update matches the claimed row.
const db = useTestDatabase();
const RUNNER_ID = "rescue-test-runner";
const UNPROTECTED_WORKER = "w-rescue-unprotected";
const PROTECTED_WORKER = "stream-init";

const abortableHandler: WorkerDefinition["handler"] = async ({ signal }) =>
	await new Promise((_resolve, reject) => {
		signal.addEventListener("abort", () => reject(signal.reason));
	});

function definition(workerId: string): WorkerDefinition {
	return { id: workerId, handler: abortableHandler };
}

async function startRunningJob(jobId: string, workerId: string): Promise<WorkerItem> {
	await db
		.client()
		.insert(schema.workerJobs)
		.values({
			id: jobId,
			workerId,
			data: "{}",
			status: "pending",
			runAt: new Date(Date.now() - 60_000),
			maxAttempts: 3,
			backoffType: "fixed",
			backoffDelayMs: 1_000,
		});
	const [item] = await workerJobRepository.claimNextBatch(
		{ workerId, runnerId: RUNNER_ID, concurrency: 1, timeoutMs: 60_000, now: new Date() },
		1,
	);
	if (!item) throw new Error("Expected the pending job to be claimed");
	workerService.pool.start(definition(workerId), item);

	return item;
}

async function statusOf(jobId: string): Promise<string | undefined> {
	const [row] = await db.client().select().from(schema.workerJobs).where(eq(schema.workerJobs.id, jobId));

	return row?.status;
}

beforeEach(() => {
	workerService.pool.setRunnerId(RUNNER_ID);
	workerService.registry.register(definition(UNPROTECTED_WORKER));
	workerService.registry.register(definition(PROTECTED_WORKER));
});

afterEach(async () => {
	workerService.pool.cancelAll();
	await workerService.pool.drain();
	workerService.registry.unregister(UNPROTECTED_WORKER);
	workerService.registry.unregister(PROTECTED_WORKER);
	workerService.pool.setRunnerId(`server-${process.pid}-${Bun.randomUUIDv7()}`);
});

describe("workerService.requeueBackgroundTasks", () => {
	test("requeues running jobs of unprotected workers and leaves protected workers running", async () => {
		await startRunningJob("rescue-unprotected-job", UNPROTECTED_WORKER);
		await startRunningJob("rescue-protected-job", PROTECTED_WORKER);
		expect(await statusOf("rescue-unprotected-job")).toBe("running");
		expect(await statusOf("rescue-protected-job")).toBe("running");

		workerService.requeueBackgroundTasks();
		await waitFor(async () => (await statusOf("rescue-unprotected-job")) === "pending");

		expect(await statusOf("rescue-unprotected-job")).toBe("pending");
		expect(await statusOf("rescue-protected-job")).toBe("running");
	});
});
