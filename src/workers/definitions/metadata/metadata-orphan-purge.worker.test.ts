import { afterEach, beforeEach, expect, test } from "bun:test";
import { serverConfig } from "@/config/server/server.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { queueMetadataOrphanPurge } from "@/services/catalog/metadata/records/orphan-purge.queue.service";
import { deleteOrphans } from "@/services/catalog/metadata/records/remove.service";
import { CancellationError } from "@/utils/async/cancellation.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { workerService } from "@/workers/worker.service";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { insertMetadata, selectMetadata } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { METADATA_ORPHAN_PURGE_WORKER_ID, metadataOrphanPurgeWorker } from "./metadata-orphan-purge.worker";

const db = useTestDatabase();
const RUNNER_ID = "orphan-purge-test-runner";
const defaultPageSize = serverConfig.database.queryChunkSize;

async function seedOrphans(count: number): Promise<void> {
	const rows = Array.from({ length: count }, (_, index) => ({
		id: `orphan-${index + 1}`,
		stableKey: `orphan-${index + 1}`,
		title: `Orphan ${index + 1}`,
		type: "movie" as const,
		releaseDate: "2020-01-01",
	}));

	await insertMetadata(db.client(), rows);
}

async function remainingIds(): Promise<string[]> {
	return (await selectMetadata(db.client())).map((row) => row.id);
}

beforeEach(() => {
	workerService.pool.setRunnerId(RUNNER_ID);
	workerService.registry.register(metadataOrphanPurgeWorker);
});

afterEach(async () => {
	serverConfig.database.queryChunkSize = defaultPageSize;
	workerService.pool.cancelAll();
	await workerService.pool.drain();
	workerService.registry.unregister(metadataOrphanPurgeWorker.id);
	workerService.pool.setRunnerId(`server-${process.pid}-${Bun.randomUUIDv7()}`);
});

test("purges every orphan in two bounded pages and reports progress after each", async () => {
	await seedOrphans(6);
	const progress: Array<{ processed: number; total: number }> = [];

	const result = await deleteOrphans(undefined, {
		pageSize: 3,
		onProgress: (processed, total) => {
			progress.push({ processed, total });
		},
	});

	expect(result).toEqual({ count: 6 });
	expect(progress).toEqual([
		{ processed: 3, total: 6 },
		{ processed: 6, total: 6 },
	]);
	expect(await remainingIds()).toEqual([]);
});

test("stops before the next page when the sweep is cancelled", async () => {
	await seedOrphans(6);
	const controller = new AbortController();

	const sweep = deleteOrphans(undefined, {
		pageSize: 3,
		signal: controller.signal,
		onProgress: (processed) => {
			if (processed === 3) controller.abort();
		},
	});

	await expect(sweep).rejects.toBeInstanceOf(CancellationError);
	expect(await remainingIds()).toEqual(["orphan-4", "orphan-5", "orphan-6"]);
});

test("a failed page keeps earlier deletions and a retry finishes the rest", async () => {
	await seedOrphans(6);
	const failure = new DomainError("internal", "second page failed", { code: "test.orphan_page_failed" });
	const realDelete = metadataRepository.deleteOrphansByIds.bind(metadataRepository);
	let calls = 0;
	const stub = stubMethod(metadataRepository, "deleteOrphansByIds", (ids: string[]) => {
		calls += 1;
		if (calls === 2) return Promise.reject(failure);

		return realDelete(ids);
	});

	try {
		await expect(deleteOrphans(undefined, { pageSize: 3 })).rejects.toMatchObject({
			category: "internal",
			code: "test.orphan_page_failed",
		});
		expect(await remainingIds()).toEqual(["orphan-4", "orphan-5", "orphan-6"]);

		stub.restore();
		await expect(deleteOrphans()).resolves.toEqual({ count: 3 });
		expect(await remainingIds()).toEqual([]);
	} finally {
		stub.restore();
	}
});

test("a failed page leaves the queued operation pending with a retry budget", async () => {
	serverConfig.database.queryChunkSize = 3;
	await seedOrphans(6);
	const failure = new DomainError("internal", "second page failed", { code: "test.orphan_page_failed" });
	const realDelete = metadataRepository.deleteOrphansByIds.bind(metadataRepository);
	let calls = 0;
	const stub = stubMethod(metadataRepository, "deleteOrphansByIds", (ids: string[]) => {
		calls += 1;
		if (calls === 2) return Promise.reject(failure);

		return realDelete(ids);
	});

	try {
		const queued = await queueMetadataOrphanPurge();
		const [item] = await workerJobRepository.claimNextBatch(
			{ workerId: METADATA_ORPHAN_PURGE_WORKER_ID, runnerId: RUNNER_ID, concurrency: 1, timeoutMs: 60_000, now: new Date() },
			1,
		);
		if (!item) throw new Error("the queued purge job was not claimable");

		workerService.pool.start(metadataOrphanPurgeWorker, item);
		await workerService.pool.drain();

		const job = (await db.client().select().from(schema.workerJobs)).find((row) => row.id === item.id);
		const operation = (await db.client().select().from(schema.workerOperations)).find((row) => row.id === queued.operationId);

		expect({ status: job?.status, attempts: job?.attempts, maxAttempts: job?.maxAttempts }).toEqual({
			status: "pending",
			attempts: 1,
			maxAttempts: 3,
		});
		expect(operation?.status).toBe("pending");
		expect(await remainingIds()).toEqual(["orphan-4", "orphan-5", "orphan-6"]);
	} finally {
		stub.restore();
	}
});
