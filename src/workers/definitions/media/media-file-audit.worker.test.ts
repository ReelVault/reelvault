import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { WorkerDefinition, WorkerHandlerContext } from "@reelvault/sdk";
import { eq } from "drizzle-orm";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { mediaRepository } from "@/repositories/media-files.repository";
import { workerJobRepository } from "@/repositories/worker.repository";
import type { WorkerItem } from "@/repositories/worker-jobs/shared.types";
import { workerOperationRepository } from "@/repositories/worker-operation.repository";
import { workerSchedulesRepository } from "@/repositories/worker-schedules.repository";
import { runMediaFileAudit } from "@/services/media/media-files/media-file-audit.utils";
import { createLogger } from "@/utils/logger.utils";
import { setWorkerRuntime } from "@/workers/core/worker.runtime";
import { WorkerQueueService } from "@/workers/core/worker-queue.service";
import { WorkerSchedulerService } from "@/workers/core/worker-scheduler.service";
import { workerService } from "@/workers/worker.service";
import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { useTimeZone } from "../../../../tests/helpers/time-zone.helper";
import { createMockWorkerRuntime, restoreWorkerRuntime } from "../../../../tests/helpers/worker-runtime.helper";
import {
	auditMediaFileTask,
	enqueueMediaFileAuditReport,
	type MediaFileAuditReportData,
	mediaFileAuditReportWorker,
	mediaFileAuditWorker,
	mediaMatchAuditScanWorker,
	scanMediaMatchAuditTask,
} from "./media-file-audit.worker";

// Audit rows come from real media rows; recognition and the audit rules run unstubbed.
const database = useTestDatabase();
// The weekly trigger's Sunday 04:30 is a wall-clock time in computeNextRunAt.
useTimeZone("UTC");

const definitions: WorkerDefinition[] = [mediaFileAuditWorker, mediaFileAuditReportWorker, mediaMatchAuditScanWorker];
const activeStubs: Array<{ restore(): void }> = [];

beforeEach(() => {
	for (const def of definitions) workerService.registry.register(def);
});

afterEach(() => {
	for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
	for (const def of definitions.toReversed()) workerService.registry.unregister(def.id);
});

function first<T>(rows: T[]): T {
	const row = rows[0];
	if (!row) throw new Error("Bulk fixture setup failed");

	return row;
}

async function insertBulkFiles(count: number, fileName = "Movie.2020.mkv"): Promise<string[]> {
	const client = database.client();
	const library = first(
		await client.insert(schema.libraries).values({ name: "Movies", type: "movies" }).returning({ id: schema.libraries.id }),
	);
	const metadata = first(
		await client
			.insert(schema.metadata)
			.values({ id: "bulk-movie", stableKey: "bulk-movie", title: "Movie", type: "movie", releaseDate: "2020-01-01" })
			.returning({ id: schema.metadata.id }),
	);
	const movie = first(
		await client.insert(schema.movies).values({ stableKey: "bulk-movie", metadataId: metadata.id }).returning({ id: schema.movies.id }),
	);

	return await client
		.insert(schema.mediaFiles)
		.values(
			Array.from({ length: count }, (_, index) => ({
				libraryId: library.id,
				metadataId: metadata.id,
				movieId: movie.id,
				filePath: `/media/bulk/${index}-${fileName}`,
				fileName,
			})),
		)
		.returning({ id: schema.mediaFiles.id })
		.then((rows) => rows.map((row) => row.id));
}

async function markAuditCompleted(completedAt: Date, status: "completed" | "failed" = "completed"): Promise<void> {
	await workerSchedulesRepository.updateExecution(mediaFileAuditReportWorker.id, {
		status,
		completedAt,
		durationMs: 1,
	});
}

function reportHandlerContext(data: MediaFileAuditReportData): WorkerHandlerContext<MediaFileAuditReportData> {
	return {
		taskId: "report-task",
		workerId: mediaFileAuditReportWorker.id,
		data,
		attempt: 1,
		signal: new AbortController().signal,
		logger: createLogger("audit-test"),
	};
}

async function auditJobs(operationId: string): Promise<WorkerItem[]> {
	return await workerJobRepository.findByOperation(operationId, 100);
}

describe("media file audit task", () => {
	test("reports a file whose name does not match its assigned title as a suspect", async () => {
		const mediaFileId = await insertMovieMediaFile(database.client(), "/media/unrelated.mkv", "zebra-documentary");

		await expect(auditMediaFileTask({ mediaFileId })).resolves.toEqual({ mediaFileId, suspect: true });
	});

	test("reports a matching file and a missing row as not suspect", async () => {
		const mediaFileId = await insertMovieMediaFile(database.client(), "/media/Movie.2020.mkv", "Movie");

		await expect(auditMediaFileTask({ mediaFileId })).resolves.toEqual({ mediaFileId, suspect: false });
		await expect(auditMediaFileTask({ mediaFileId: "missing" })).resolves.toEqual({ mediaFileId: "missing", suspect: false });
	});

	test("queues one full-catalog report job and scans 1,000 files in one set-based pass", async () => {
		await insertBulkFiles(1_000);
		const operationId = "operation-bulk";
		await workerOperationRepository.create({ id: operationId, type: mediaMatchAuditScanWorker.id });

		await expect(scanMediaMatchAuditTask({}, { operationId })).resolves.toEqual({ requested: 1, queued: 1, skipped: false });

		const queued = await auditJobs(operationId);
		expect(queued.map((job) => job.workerId)).toEqual(["media-files-audit"]);
		expect(JSON.parse(queued[0]?.data ?? "{}").changedSinceSeconds).toBeNull();

		const originalScan = mediaRepository.scanAuditRows;
		const passes = stubMethod(mediaRepository, "scanAuditRows", (onPage: never, since: never) => {
			return originalScan(onPage, since);
		});
		activeStubs.push(passes);

		await expect(runMediaFileAudit()).resolves.toEqual({ totalFilesChecked: 1_000, suspectCount: 0 });
		expect(passes.calls).toHaveLength(1);
	});

	test("an incremental audit scans only rows changed since the last completed run", async () => {
		await insertBulkFiles(2);
		// The two bulk files were audited two minutes ago; only the file inserted
		// after the completed timestamp is new.
		await database
			.client()
			.update(schema.mediaFiles)
			.set({ updatedAt: new Date(Date.now() - 120_000) });
		const completedAt = new Date(Date.now() - 60_000);
		await markAuditCompleted(completedAt);
		const changedId = await insertMovieMediaFile(database.client(), "/media/unrelated.mkv", "changed-title");
		const operationId = "operation-changed";
		await workerOperationRepository.create({ id: operationId, type: mediaMatchAuditScanWorker.id });

		await expect(scanMediaMatchAuditTask({}, { operationId })).resolves.toEqual({ requested: 1, queued: 1, skipped: false });
		const queued = await auditJobs(operationId);
		const sinceSeconds: number = JSON.parse(queued[0]?.data ?? "{}").changedSinceSeconds;
		expect(sinceSeconds).toBe(Math.floor(completedAt.getTime() / 1000));

		const report = await mediaFileAuditReportWorker.handler(reportHandlerContext({ changedSinceSeconds: sinceSeconds }));
		expect(report).toEqual({ totalFilesChecked: 1, suspectCount: 1 });
		const findings = await database.client().select().from(schema.scanFindings);
		expect(findings.map((row) => ({ mediaFileId: row.mediaFileId, source: row.source, reason: row.reason }))).toEqual([
			{ mediaFileId: changedId, source: "audit", reason: "suspect_match" },
		]);
		expect(JSON.parse(findings[0]?.detail ?? "{}").reasons.map((reason: { code: string }) => reason.code)).toEqual(["title_mismatch"]);
	});

	test("a full audit keeps an ignored suspect ignored and drops the finding of a file that looks right again", async () => {
		const ignoredId = await insertMovieMediaFile(database.client(), "/media/unrelated.mkv", "zebra-documentary");
		const fixedId = await insertMovieMediaFile(database.client(), "/media/Other.2020.mkv", "unrelated-title");
		await runMediaFileAudit();
		await database
			.client()
			.update(schema.scanFindings)
			.set({ ignoredAt: new Date() })
			.where(eq(schema.scanFindings.mediaFileId, ignoredId));
		expect(new Set((await database.client().select().from(schema.scanFindings)).map((row) => row.mediaFileId))).toEqual(
			new Set([ignoredId, fixedId]),
		);

		await database.client().update(schema.metadata).set({ title: "Other" }).where(eq(schema.metadata.id, "unrelated-title"));
		await runMediaFileAudit();

		const findings = await database.client().select().from(schema.scanFindings);
		expect(findings.map((row) => ({ mediaFileId: row.mediaFileId, ignored: row.ignoredAt !== null }))).toEqual([
			{ mediaFileId: ignoredId, ignored: true },
		]);
	});

	test("an unchanged catalog after a completed audit queues no report job", async () => {
		await insertBulkFiles(3);
		await markAuditCompleted(new Date(Date.now() + 60_000));
		const operationId = "operation-unchanged";
		await workerOperationRepository.create({ id: operationId, type: mediaMatchAuditScanWorker.id });

		await expect(scanMediaMatchAuditTask({}, { operationId })).resolves.toEqual({ requested: 0, queued: 0, skipped: true });
		expect(await auditJobs(operationId)).toEqual([]);
	});

	test("converts revision failures to domain errors", async () => {
		activeStubs.push(stubMethod(mediaRepository, "getCatalogAuditRevision", () => Promise.reject(new Error("database unavailable"))));

		await expect(scanMediaMatchAuditTask({})).rejects.toMatchObject({ code: "media.audit_scan_failed" });
	});
});

describe("media match audit scan scheduling", () => {
	test("a forced audit still scans the whole catalog when it is unchanged", async () => {
		await insertBulkFiles(3);
		await markAuditCompleted(new Date(Date.now() + 60_000));
		const operationId = "operation-forced";
		await workerOperationRepository.create({ id: operationId, type: mediaMatchAuditScanWorker.id });

		await expect(scanMediaMatchAuditTask({ force: true }, { operationId })).resolves.toEqual({ requested: 1, queued: 1, skipped: false });
		const queued = await auditJobs(operationId);
		expect(queued.map((job) => job.workerId)).toEqual(["media-files-audit"]);
		const sinceSeconds: number | null = JSON.parse(queued[0]?.data ?? "{}").changedSinceSeconds;
		expect(sinceSeconds).toBeNull();

		const report = await mediaFileAuditReportWorker.handler(reportHandlerContext({ changedSinceSeconds: sinceSeconds }));
		expect(report.totalFilesChecked).toBe(3);
	});

	test("a failed prior audit does not suppress the next scheduled scan", async () => {
		await insertBulkFiles(3);
		await markAuditCompleted(new Date(Date.now() + 60_000), "failed");
		const operationId = "operation-after-failure";
		await workerOperationRepository.create({ id: operationId, type: mediaMatchAuditScanWorker.id });

		await expect(scanMediaMatchAuditTask({}, { operationId })).resolves.toEqual({ requested: 1, queued: 1, skipped: false });
		expect((await auditJobs(operationId)).map((job) => job.workerId)).toEqual(["media-files-audit"]);
	});

	test("a full audit does not fold into a pending incremental report", async () => {
		await insertBulkFiles(2);
		await markAuditCompleted(new Date(Date.now() - 60_000));
		const incrementalOp = "operation-incremental-pending";
		await workerOperationRepository.create({ id: incrementalOp, type: mediaMatchAuditScanWorker.id });

		await expect(scanMediaMatchAuditTask({}, { operationId: incrementalOp })).resolves.toEqual({
			requested: 1,
			queued: 1,
			skipped: false,
		});

		const fullOp = "operation-full-request";
		await workerOperationRepository.create({ id: fullOp, type: mediaFileAuditReportWorker.id });
		const enqueued = await enqueueMediaFileAuditReport({ operationId: fullOp });

		expect(enqueued.operationId).toBe(fullOp);
		expect((await auditJobs(fullOp)).map((job) => job.workerId)).toEqual(["media-files-audit"]);
	});
});

describe("media audit weekly schedule", () => {
	test("the weekly trigger queues one scan that skips an unchanged completed catalog", async () => {
		await insertBulkFiles(2);
		await markAuditCompleted(new Date(Date.now() + 60_000));
		setWorkerRuntime({
			...createMockWorkerRuntime({
				registry: {
					getAll: () => definitions,
					get: (id: string) => definitions.find((def) => def.id === id),
					has: (id: string) => definitions.some((def) => def.id === id),
				},
			}),
			queue: new WorkerQueueService(),
		});

		try {
			const scheduler = new WorkerSchedulerService();
			// Saturday: the first pass only arms the deadline computed from default triggers.
			await scheduler.evaluateTriggers(new Date("2026-11-21T04:29:00.000Z"));

			expect((await workerSchedulesRepository.getSchedule(mediaMatchAuditScanWorker.id))?.nextRunAt).toEqual(
				new Date("2026-11-22T04:30:00.000Z"),
			);
			expect((await workerSchedulesRepository.getSchedule(mediaFileAuditReportWorker.id))?.nextRunAt).toBeNull();

			// Sunday 04:31: the deadline fires once as a scan job; the revision gate
			// queues no report job and no per-file jobs.
			await scheduler.evaluateTriggers(new Date("2026-11-22T04:31:00.000Z"));

			const { items } = await workerJobRepository.listItems({ limit: 100, offset: 0 });
			const scanJob = items.find((job) => job.workerId === mediaMatchAuditScanWorker.id);
			expect(items.filter((job) => job.workerId === mediaMatchAuditScanWorker.id)).toHaveLength(1);
			expect(items.filter((job) => job.workerId === mediaFileAuditReportWorker.id)).toHaveLength(0);
			expect(items.filter((job) => job.workerId === mediaFileAuditWorker.id)).toHaveLength(0);

			await expect(scanMediaMatchAuditTask({}, { operationId: scanJob?.operationId ?? undefined })).resolves.toEqual({
				requested: 0,
				queued: 0,
				skipped: true,
			});
			expect(
				(await workerJobRepository.listItems({ limit: 100, offset: 0 })).items.filter(
					(job) => job.workerId === mediaFileAuditReportWorker.id,
				),
			).toHaveLength(0);
		} finally {
			restoreWorkerRuntime();
		}
	});
});
