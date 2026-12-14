import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { WorkerDefinition } from "@reelvault/sdk/common";
import { eq } from "drizzle-orm";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import type { WorkerItem } from "@/repositories/workers/worker-jobs.types";
import { metadataRefreshCoordinator } from "@/services/catalog/metadata/refresh/metadata-refresh.coordinator";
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

async function insertPendingJob(jobId: string, workerId: string): Promise<void> {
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
}

async function claimJob(workerId: string): Promise<WorkerItem> {
	const [item] = await workerJobRepository.claimNextBatch(
		{ workerId, runnerId: RUNNER_ID, concurrency: 1, timeoutMs: 60_000, now: new Date() },
		1,
	);
	if (!item) throw new Error("Expected the pending job to be claimed");

	return item;
}

async function startRunningJob(jobId: string, workerId: string): Promise<WorkerItem> {
	await insertPendingJob(jobId, workerId);
	const item = await claimJob(workerId);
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

describe("workerService.cancelItem", () => {
	test("cancels a pending job by id and leaves another worker's job pending", async () => {
		await insertPendingJob("cancel-pending-job", UNPROTECTED_WORKER);
		await insertPendingJob("cancel-other-worker-job", PROTECTED_WORKER);

		expect(await workerService.cancelItem("cancel-pending-job")).toBe(true);

		expect(await statusOf("cancel-pending-job")).toBe("cancelled");
		expect(await statusOf("cancel-other-worker-job")).toBe("pending");
	});

	test("cancels a running job that is not executing in this process", async () => {
		await insertPendingJob("cancel-running-job", UNPROTECTED_WORKER);
		await claimJob(UNPROTECTED_WORKER);

		expect(await workerService.cancelItem("cancel-running-job")).toBe(true);

		expect(await statusOf("cancel-running-job")).toBe("cancelled");
	});

	test("aborts the execution of a running job it cancels", async () => {
		await startRunningJob("cancel-executing-job", UNPROTECTED_WORKER);

		await workerService.cancelItem("cancel-executing-job");

		await waitFor(
			async () =>
				(await statusOf("cancel-executing-job")) === "cancelled" && !workerService.pool.getActiveJobIds().includes("cancel-executing-job"),
		);
		expect(await statusOf("cancel-executing-job")).toBe("cancelled");
		expect(workerService.pool.getActiveJobIds()).not.toContain("cancel-executing-job");
	});

	test("returns false for a missing job", async () => {
		expect(await workerService.cancelItem("cancel-missing-job")).toBe(false);
	});

	test("returns false for a completed job and leaves it completed", async () => {
		await insertPendingJob("cancel-completed-job", UNPROTECTED_WORKER);
		await claimJob(UNPROTECTED_WORKER);
		await workerJobRepository.complete("cancel-completed-job", RUNNER_ID, "{}");

		expect(await workerService.cancelItem("cancel-completed-job")).toBe(false);

		expect(await statusOf("cancel-completed-job")).toBe("completed");
	});

	test("returns false when the job was already cancelled", async () => {
		await insertPendingJob("cancel-twice-job", UNPROTECTED_WORKER);
		expect(await workerService.cancelItem("cancel-twice-job")).toBe(true);

		expect(await workerService.cancelItem("cancel-twice-job")).toBe(false);

		expect(await statusOf("cancel-twice-job")).toBe("cancelled");
	});
});

describe("workerService.unregisterWorker metadata refresh", () => {
	test("unregistering the worker drops a batch primed behind its running job", async () => {
		const existing = workerService.registry.get("metadata-refresh");
		if (!existing) workerService.registry.register(definition("metadata-refresh"));
		const runs: string[] = [];
		metadataRefreshCoordinator.prime(
			"m-unregister",
			"all",
			(scope) => {
				runs.push(`primed:${scope}`);
				return Promise.resolve();
			},
			"refresh",
		);
		try {
			expect(await workerService.unregisterWorker("metadata-refresh")).toBe(true);
			const refresh = metadataRefreshCoordinator.request(
				"m-unregister",
				"images",
				(scope) => {
					runs.push(`refresh:${scope}`);
					return Promise.resolve(scope);
				},
				"refresh",
			);
			await expect(refresh).resolves.toBe("images");
			expect(runs).toEqual(["refresh:images"]);
		} finally {
			metadataRefreshCoordinator.unprime("m-unregister", "refresh");
			if (existing && !workerService.registry.has("metadata-refresh")) workerService.registry.register(existing);
		}
	});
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
