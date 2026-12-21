import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { truncate } from "node:fs/promises";
import { join } from "node:path";

import type { WorkerDefinition } from "@reelvault/sdk";
import { eq } from "drizzle-orm";

import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { CORE_ARTIFACTS_OWNER } from "@/integrations/drizzle-orm/constants/media-artifacts.constants";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { ffMpegService } from "@/integrations/ffmpeg/ffmpeg.service";
import { trickplayService } from "@/modules/trickplay/trickplay.service";
import { mediaArtifactsRepository } from "@/repositories/artifacts/media-artifacts.repository";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { mediaArtifactsService } from "@/services/artifacts/media-artifacts.service";
import { GIB } from "@/utils/bytes/bytes.utils";
import { WorkerQueueService } from "@/workers/core/worker-queue.service";
import { getWorkerRuntime, setWorkerRuntime } from "@/workers/core/worker.runtime";
import { getWorkerClaimPacing, WORKER_DEFERRED } from "@/workers/worker.types";

import { noopLogger } from "../../../../tests/helpers/logger.helper";
import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { insertLibraryPaths } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { createMockWorkerRuntime } from "../../../../tests/helpers/worker-runtime.helper";
import {
	enqueueTrickplayGeneration,
	enqueueTrickplayGenerationForLibrary,
	enqueueTrickplayGenerationMany,
	SKIP_RETRY_ATTEMPT_LIMIT,
	trickplayGenerateWorker,
} from "./trickplay-generate.worker";

// Operations and jobs run against the migrated test database through the real queue. The worker
// runtime's registry is the only fake: it decides which worker ids exist. The worker pool never runs anything.
const db = useTestDatabase();
const definition: WorkerDefinition = { id: trickplayGenerateWorker.id, handler: async () => undefined };
// The service singleton installs the production runtime at import; restore it so other files keep it.
const previousRuntime = getWorkerRuntime();
const stubs: Array<{ restore(): void }> = [];

beforeEach(() => {
	setWorkerRuntime({
		...createMockWorkerRuntime({ registry: { get: (id: string) => (id === definition.id ? definition : undefined) } }),
		queue: new WorkerQueueService(),
	});
	// The pacing lives on the definition across tests; each test starts outside a cooldown.
	const pacing = getWorkerClaimPacing(trickplayGenerateWorker);
	if (pacing) pacing.pausedUntilMs = 0;
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	setWorkerRuntime(previousRuntime);
	systemSettingsStore.clearRuntimeValues();
	setSystemTime();
});

async function operationRows() {
	return await db.client().select().from(schema.workerOperations);
}

async function jobRows() {
	return await db.client().select().from(schema.workerJobs);
}

async function runTrickplayHandler(mediaFileId: string, options: { taskId?: string; attempt?: number } = {}) {
	return await trickplayGenerateWorker.handler({
		taskId: options.taskId ?? "task-1",
		workerId: trickplayGenerateWorker.id,
		data: { mediaFileId },
		attempt: options.attempt ?? 1,
		signal: new AbortController().signal,
		updateProgress: () => Promise.resolve(),
		extendTimeout: () => undefined,
		logger: noopLogger(),
	});
}

const DURATION_SECONDS = 600;
const SPRITE_BYTES = 200;

/** Every WebP target in an ffmpeg command. */
function webpOutputs(args: readonly string[]): string[] {
	return args.filter((arg) => arg.endsWith(".webp") && !arg.startsWith("-") && !arg.includes("%"));
}

async function seedMediaFile(name: string): Promise<string> {
	const mediaFileId = await insertMovieMediaFile(db.client(), `/media/${name}.mkv`, `metadata-${name}`);
	await db.client().update(schema.mediaFiles).set({ duration: DURATION_SECONDS }).where(eq(schema.mediaFiles.id, mediaFileId));
	const [existingRoot] = await db
		.client()
		.select({ id: schema.libraryPaths.id })
		.from(schema.libraryPaths)
		.where(eq(schema.libraryPaths.path, "/media"));
	if (!existingRoot) {
		const [mediaFile] = await db
			.client()
			.select({ libraryId: schema.mediaFiles.libraryId })
			.from(schema.mediaFiles)
			.where(eq(schema.mediaFiles.id, mediaFileId));
		if (!mediaFile) throw new Error("Expected a media file row");
		await insertLibraryPaths(db.client(), { libraryId: mediaFile.libraryId, stableKey: "test-root-media", path: "/media" });
	}

	return mediaFileId;
}

/** Stores a trickplay artifact whose sparse file is stretched to `bytes`, so storage totals see the size. */
async function storeArtifactOfSize(mediaFileId: string, bytes: number): Promise<void> {
	const artifact = await mediaArtifactsService.write(CORE_ARTIFACTS_OWNER, {
		mediaFileId,
		kind: "trickplay",
		contentType: "image/webp",
		content: new Uint8Array(16),
	});
	const row = await mediaArtifactsRepository.findById(artifact.id);
	if (!row) throw new Error("Expected the artifact row to exist");

	await truncate(join(serverConfig.paths.artifacts, row.storageKey), bytes);
	await mediaArtifactsService.invalidateByteTotals();
}

async function insertRunningJob(mediaFileId: string, attempts: number, operationId?: string): Promise<void> {
	await db
		.client()
		.insert(schema.workerJobs)
		.values({
			id: "task-1",
			workerId: trickplayGenerateWorker.id,
			operationId,
			data: JSON.stringify({ mediaFileId }),
			status: "running",
			attempts,
			runAt: new Date(0),
			startedAt: new Date(0),
			leaseUntil: new Date(60_000),
		});
}

describe("trickplayGenerateWorker handler cooldown", () => {
	// The clock is pinned at the epoch and the cooldown at its 60 s maximum: if the handler slept
	// the cooldown instead of turning it into a claim gate, this test would run past the test
	// timeout. The armed gate is the outcome the pacing is supposed to produce.
	test("finishing a file arms the claim gate and leaves the pending backlog untouched", async () => {
		setSystemTime(new Date(0));
		systemSettingsStore.setRuntimeValues({ "trickplay.jobCooldownMs": 60_000 });
		stubs.push(stubMethod(trickplayService, "generateForMediaFile", () => ({ mediaFileId: "mf-1", frames: 4, sprites: 1 })));
		const postpone = stubMethod(workerJobRepository, "postponePending", async () => 0);
		stubs.push(postpone);
		await db
			.client()
			.insert(schema.workerJobs)
			.values({
				id: "job-next",
				workerId: trickplayGenerateWorker.id,
				data: JSON.stringify({ mediaFileId: "mf-next" }),
				status: "pending",
				runAt: new Date(0),
			});

		const result = await runTrickplayHandler("mf-1");

		expect(result).toEqual({ mediaFileId: "mf-1", frames: 4, sprites: 1 });
		// Pacing is an in-memory gate now: no statement rewrites the backlog per file.
		expect(postpone.calls).toEqual([]);
		expect(getWorkerClaimPacing(trickplayGenerateWorker)?.pausedUntilMs).toBe(60_000);
		const [next] = await jobRows();
		expect(next?.runAt).toEqual(new Date(0));
	});

	test("a file enqueued during the cooldown is scheduled for the end of the cooldown", async () => {
		setSystemTime(new Date(0));
		systemSettingsStore.setRuntimeValues({ "trickplay.jobCooldownMs": 60_000 });
		stubs.push(stubMethod(trickplayService, "generateForMediaFile", () => ({ mediaFileId: "mf-2", frames: 4, sprites: 1 })));
		await runTrickplayHandler("mf-2");

		const item = await enqueueTrickplayGeneration("mf-after");

		expect(item.runAt).toEqual(new Date(60_000));
	});
});

describe("trickplayGenerateWorker handler skip retry", () => {
	test("a skipped file keeps its job queued for a later claim and does not arm the claim gate", async () => {
		setSystemTime(new Date(0));
		systemSettingsStore.setRuntimeValues({ "trickplay.jobCooldownMs": 60_000 });
		stubs.push(
			stubMethod(trickplayService, "generateForMediaFile", () => ({
				mediaFileId: "mf-1",
				frames: 0,
				sprites: 0,
				skipped: "storage-budget",
			})),
		);
		await insertRunningJob("mf-1", 1);

		const result = await runTrickplayHandler("mf-1");

		// The marker is what keeps the pool from writing a terminal outcome.
		expect(result).toBe(WORKER_DEFERRED);
		// The job is pending again, due after the retry delay: a later claim retries it.
		const [job] = await jobRows();
		expect(job).toMatchObject({ status: "pending", runAt: new Date(300_000) });
		// A no-op job must not pace the next claim at the cooldown.
		expect(getWorkerClaimPacing(trickplayGenerateWorker)?.pausedUntilMs).toBe(0);
	});

	test("a deferred job moves its operation back from running to pending", async () => {
		setSystemTime(new Date(0));
		stubs.push(
			stubMethod(trickplayService, "generateForMediaFile", () => ({
				mediaFileId: "mf-1",
				frames: 0,
				sprites: 0,
				skipped: "storage-budget",
			})),
		);
		await db
			.client()
			.insert(schema.workerOperations)
			.values({ id: "op-defer", type: trickplayGenerateWorker.id, status: "running", totalItems: 1, runningItems: 1 });
		await insertRunningJob("mf-1", 1, "op-defer");

		const result = await runTrickplayHandler("mf-1");

		expect(result).toBe(WORKER_DEFERRED);
		// The deferred job is waiting again, so the operation cannot stay running.
		const [operation] = await operationRows();
		expect(operation).toMatchObject({ status: "pending", pendingItems: 1, runningItems: 0 });
	});

	test("a stale attempt cannot defer the row a newer claim owns", async () => {
		setSystemTime(new Date(0));
		stubs.push(
			stubMethod(trickplayService, "generateForMediaFile", () => ({
				mediaFileId: "mf-1",
				frames: 0,
				sprites: 0,
				skipped: "storage-budget",
			})),
		);
		// The force-released first attempt still runs while the row was requeued and
		// re-claimed (attempt 2). Its late skip must not move the newer attempt's row.
		await insertRunningJob("mf-1", 2);

		const result = await runTrickplayHandler("mf-1", { attempt: 1 });

		// The guard lost: the late skip result flows through instead of deferring.
		expect(result).toEqual({ mediaFileId: "mf-1", frames: 0, sprites: 0, skipped: "storage-budget" });
		const [job] = await jobRows();
		expect(job?.status).toBe("running");
	});

	test("a permanently blocked file stops retrying at the attempt cap", async () => {
		setSystemTime(new Date(0));
		stubs.push(
			stubMethod(trickplayService, "generateForMediaFile", () => ({
				mediaFileId: "mf-1",
				frames: 0,
				sprites: 0,
				skipped: "storage-budget",
			})),
		);
		await insertRunningJob("mf-1", SKIP_RETRY_ATTEMPT_LIMIT);

		const result = await runTrickplayHandler("mf-1", { attempt: SKIP_RETRY_ATTEMPT_LIMIT });

		// No defer left: the skip result flows through and the pool finishes the job.
		expect(result).toEqual({ mediaFileId: "mf-1", frames: 0, sprites: 0, skipped: "storage-budget" });
		const [job] = await jobRows();
		expect(job?.status).toBe("running");
	});

	test("a budget-skipped job generates on its next claim once the budget is freed, without an admin pass", async () => {
		setSystemTime(new Date(0));
		systemSettingsStore.setRuntimeValue("system.artifacts.coreMaxStorageGb", 1);
		await mediaArtifactsService.invalidateByteTotals();
		stubs.push(
			stubMethod(ffMpegService, "runToCompletion", async (args: string[]) => {
				const outputs = webpOutputs(args);
				if (outputs.length === 0) throw new Error("The ffmpeg command has no output path");
				for (const path of outputs) await Bun.write(path, new Uint8Array(SPRITE_BYTES));

				return { exitCode: 0, stderr: "" };
			}),
		);
		const mediaFileId = await seedMediaFile("movie");
		const otherFileId = await seedMediaFile("other");
		// Another file's previews fill the whole budget, so this file's generation is refused.
		await storeArtifactOfSize(otherFileId, GIB);
		await insertRunningJob(mediaFileId, 1);

		const first = await runTrickplayHandler(mediaFileId);

		expect(first).toBe(WORKER_DEFERRED);
		const [deferred] = await jobRows();
		expect(deferred).toMatchObject({ status: "pending", runAt: new Date(300_000) });

		// The previews holding the budget are removed and five minutes pass: the job
		// is due again and the ordinary claim path picks it up, no admin pass involved.
		const otherArtifacts = await mediaArtifactsService.list(otherFileId);
		await mediaArtifactsService.deleteByIds(
			otherFileId,
			otherArtifacts.map((artifact) => artifact.id),
		);
		await mediaArtifactsService.invalidateByteTotals();
		setSystemTime(new Date(300_000));
		const [claimed] = await workerJobRepository.claimNextBatch(
			{ workerId: trickplayGenerateWorker.id, runnerId: "runner-1", concurrency: 1, timeoutMs: 60_000, now: new Date() },
			1,
		);
		if (!claimed) throw new Error("Expected the deferred job to be claimable");

		const second = await runTrickplayHandler(mediaFileId, { attempt: claimed.attempts });

		expect(second).toEqual({ mediaFileId, frames: 60, sprites: 3 });
		expect(await mediaArtifactsService.list(mediaFileId)).toHaveLength(4);
	});
});

describe("enqueueTrickplayGenerationMany", () => {
	test("queues nothing for a pass while the storage budget is exhausted", async () => {
		stubs.push(stubMethod(trickplayService, "isStorageBudgetExhausted", () => true));

		const result = await enqueueTrickplayGenerationMany(["mf-1", "mf-2"]);

		expect(result).toEqual({ operationId: undefined, items: [] });
		expect(await operationRows()).toEqual([]);
	});
});

describe("enqueueTrickplayGenerationForLibrary", () => {
	test("opens a library operation and attaches the file's job to it", async () => {
		const item = await enqueueTrickplayGenerationForLibrary("mf-1", "library-a");

		const [operation] = await operationRows();
		expect(operation).toMatchObject({ type: "trickplay-generate", referenceType: "library", referenceId: "library-a" });
		if (!operation) throw new Error("Expected the enqueue to open an operation");
		expect(item.operationId).toBe(operation.id);
		expect(await jobRows()).toMatchObject([
			{
				workerId: "trickplay-generate",
				operationId: operation.id,
				dedupeKey: "mf-1",
				referenceType: "media-file",
				referenceId: "mf-1",
			},
		]);
	});

	test("attaches later files of the same library to the open operation", async () => {
		await enqueueTrickplayGenerationForLibrary("mf-2a", "library-b");
		const second = await enqueueTrickplayGenerationForLibrary("mf-2b", "library-b");

		const operations = await operationRows();
		expect(operations).toHaveLength(1);
		const [operation] = operations;
		if (!operation) throw new Error("Expected the enqueues to open an operation");
		expect(second.operationId).toBe(operation.id);
		expect((await jobRows()).map((job) => job.operationId)).toEqual([operation.id, operation.id]);
	});

	test("opens a new operation once the library's last one has finished", async () => {
		await db.client().insert(schema.workerOperations).values({
			id: "op-done",
			type: trickplayGenerateWorker.id,
			status: "completed",
			referenceType: "library",
			referenceId: "library-e",
		});

		const item = await enqueueTrickplayGenerationForLibrary("mf-5", "library-e");

		const fresh = (await operationRows()).find((row) => row.id === item.operationId);
		expect(item.operationId).not.toBe("op-done");
		expect(fresh).toMatchObject({ status: "pending", referenceType: "library", referenceId: "library-e" });
	});

	test("drops the fresh operation when the file's job already exists under another operation", async () => {
		await db.client().insert(schema.workerOperations).values({ id: "op-elsewhere", type: trickplayGenerateWorker.id });
		await db.client().insert(schema.workerJobs).values({
			id: "job-existing",
			workerId: trickplayGenerateWorker.id,
			operationId: "op-elsewhere",
			dedupeKey: "mf-3",
			data: "{}",
			status: "pending",
			runAt: new Date(),
		});

		const item = await enqueueTrickplayGenerationForLibrary("mf-3", "library-c");

		expect(item).toMatchObject({ id: "job-existing", operationId: "op-elsewhere" });
		expect((await operationRows()).map((row) => row.id)).toEqual(["op-elsewhere"]);
		expect(await jobRows()).toHaveLength(1);
	});

	test("files enqueued at the same time share one library operation", async () => {
		// Both calls start before either finishes its lookup. The per-library lock is what keeps them to one operation.
		const items = await Promise.all([
			enqueueTrickplayGenerationForLibrary("mf-6a", "library-d"),
			enqueueTrickplayGenerationForLibrary("mf-6b", "library-d"),
		]);

		const [operation] = await operationRows();
		if (!operation) throw new Error("Expected the enqueues to open an operation");
		expect(await operationRows()).toHaveLength(1);
		expect(items.map((item) => item.operationId)).toEqual([operation.id, operation.id]);
		expect(await jobRows()).toHaveLength(2);
	});

	test("removes the fresh operation and rethrows when the enqueue is refused", async () => {
		// With no registered worker the real queue refuses the job, and the operation it opened must not be left behind.
		setWorkerRuntime({ ...createMockWorkerRuntime({ registry: { get: () => undefined } }), queue: new WorkerQueueService() });

		await expect(enqueueTrickplayGenerationForLibrary("mf-7", "library-f")).rejects.toMatchObject({
			category: "not_found",
			code: "worker.not_found",
		});
		expect(await operationRows()).toEqual([]);
	});
});
