import { afterEach, describe, expect, test } from "bun:test";

import type { Logger } from "@reelvault/sdk/common";

import { serverConfig } from "@/config/server/server.config";
import { LIBRARY_SCAN_PRIORITY, MINUTE } from "@/config/server/server.constants";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { scanBlockedPathsRepository } from "@/repositories/libraries/scan-blocked-paths.repository";
import type { ScanCheckpoint } from "@/repositories/libraries/scan-state.repository";
import type { ScanProgress } from "@/repositories/workers/worker-operation/scan-progress.types";
import type { LocalLibraryWithRelations } from "@/utils/media/library.types";
import { setWorkerRuntime } from "@/workers/core/worker.runtime";

import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { createMockWorkerRuntime, restoreWorkerRuntime } from "../../../../tests/helpers/worker-runtime.helper";
import { enqueueLibraryScan, type LibraryScanTaskDependencies, libraryScanWorker, scanLibraryTask } from "./library-scan.worker";

// Queued jobs are written to the migrated test database and read back. The worker runtime is
// the only fake: its registry says which worker ids exist.
const db = useTestDatabase();

interface TestHarness {
	dependencies: LibraryScanTaskDependencies;
	events: string[];
	checkpoints: Map<string, ScanCheckpoint>;
	ingested: string[];
	refreshed: string[];
	progress: ScanProgress[];
	startedNotifications: Array<{ libraryId: string; libraryTitle?: string | undefined }>;
	progressNotifications: Array<{ libraryId: string; percent: number }>;
	changedPathScans: Array<readonly string[] | undefined>;
	prunedRoots: string[][];
	getPruneCount(): number;
	enqueueFailure: Error;
}

function createHarness(options?: {
	scanResult?: {
		filePaths: string[];
		newFilePaths: string[];
		changedMediaFileIds: string[];
		unchangedFilePaths?: string[];
		removedFilePaths: string[];
		incompleteRoots?: string[];
	};
	mode?: "full" | "incremental";
	failIngestAt?: number;
	failedFileCount?: number;
	scanTimeoutMinutes?: number | null | undefined;
}): TestHarness {
	const events: string[] = [];
	const checkpoints = new Map<string, ScanCheckpoint>();
	const ingested: string[] = [];
	const refreshed: string[] = [];
	const progress: ScanProgress[] = [];
	const startedNotifications: Array<{ libraryId: string; libraryTitle?: string | undefined }> = [];
	const progressNotifications: Array<{ libraryId: string; percent: number }> = [];
	const changedPathScans: Array<readonly string[] | undefined> = [];
	const prunedRoots: string[][] = [];
	let prunes = 0;
	const library: LocalLibraryWithRelations = {
		id: "library-1",
		name: "Movies",
		type: "movies",
		sortOrder: 0,
		imageId: null,
		icon: null,
		metadataStorageMode: "database",
		sidecarFlavor: "reelvault",
		metadataLanguage: null,
		scanTimeoutMinutes: options?.scanTimeoutMinutes ?? null,
		createdAt: new Date(0).toISOString(),
		updatedAt: new Date(0).toISOString(),
		paths: [],
		mediaFiles: [],
	};
	const enqueueFailure = new Error("aborted mid-enqueue");
	let ingestCalls = 0;
	const dependencies: LibraryScanTaskDependencies = {
		findLibrary: () => Promise.resolve(library),
		scanPaths: (_libraryId, type, paths, _signal, changedPaths) => {
			events.push(`scan:${type}:${paths.join(",")}`);
			changedPathScans.push(changedPaths);
			const scanResult = options?.scanResult ?? { filePaths: [], newFilePaths: [], changedMediaFileIds: [], removedFilePaths: [] };

			return Promise.resolve({
				...scanResult,
				unchangedFilePaths: scanResult.unchangedFilePaths ?? [],
				incompleteRoots: scanResult.incompleteRoots ?? [],
			});
		},
		getScanMode: () => options?.mode ?? "full",
		enqueueMediaFileIngest: (data) => {
			ingestCalls += 1;
			if (options?.failIngestAt !== undefined && ingestCalls > options.failIngestAt) {
				return Promise.reject(enqueueFailure);
			}

			ingested.push(data.filePath);

			return Promise.resolve({ id: `ingest-${ingestCalls}` });
		},
		enqueueMediaFileRefresh: (mediaFileId) => {
			refreshed.push(mediaFileId);

			return Promise.resolve({ id: `refresh-${mediaFileId}` });
		},
		enqueueSubtitlePreExtraction: () => {
			events.push("subtitle-preextract");

			return Promise.resolve();
		},
		publishScanStarted: () => events.push("started"),
		emitScanCompleted: (input) => {
			events.push(`completed:errors=${input.errors}`);
		},
		notifyScanStarted: (input) => startedNotifications.push(input),
		notifyScanProgress: (input) => progressNotifications.push(input),
		notifyScanCompleted: (input) => events.push(`notified:${input.libraryId}${input.libraryTitle ? `:${input.libraryTitle}` : ""}`),
		loadCheckpoint: (libraryId) => Promise.resolve(checkpoints.get(libraryId)),
		saveCheckpoint: (libraryId, checkpoint) => {
			checkpoints.set(libraryId, structuredClone(checkpoint));
			events.push("checkpoint");

			return Promise.resolve();
		},
		deleteCheckpoint: (libraryId) => {
			checkpoints.delete(libraryId);
			events.push("checkpoint-cleared");

			return Promise.resolve();
		},
		updateScanProgress: (_operationId, update) => {
			progress.push(structuredClone(update));

			return Promise.resolve();
		},
		filterBlockedPaths: (libraryId, paths) => scanBlockedPathsRepository.filterUnblocked(libraryId, paths),
		countFailedFiles: () => Promise.resolve(options?.failedFileCount ?? 0),
		pruneScanFindings: (_libraryId, _scannedFilePaths, scannedRoots) => {
			prunes++;
			prunedRoots.push([...scannedRoots]);

			return Promise.resolve();
		},
	};

	return {
		dependencies,
		events,
		checkpoints,
		ingested,
		refreshed,
		progress,
		startedNotifications,
		progressNotifications,
		changedPathScans,
		prunedRoots,
		getPruneCount: () => prunes,
		enqueueFailure,
	};
}

afterEach(() => {
	restoreWorkerRuntime();
	systemSettingsStore.clearRuntimeValues();
});

function warningLogger(warnings: Array<{ message: string; meta?: Record<string, unknown> | undefined }>): Logger {
	return {
		trace: () => undefined,
		debug: () => undefined,
		info: () => undefined,
		warn: (message, meta) => warnings.push({ message, meta }),
		error: () => undefined,
		fatal: () => undefined,
		child: () => warningLogger(warnings),
		time: () => () => undefined,
	};
}

describe("library scan queue priority", () => {
	test("a library scan is stored as a pending job at the library scan priority, deduped per library", async () => {
		setWorkerRuntime(createMockWorkerRuntime({ registry: { get: (id) => (id === libraryScanWorker.id ? libraryScanWorker : undefined) } }));

		await enqueueLibraryScan({ libraryId: "library-1" });
		await enqueueLibraryScan({ libraryId: "library-1" });

		const jobs = await db.client().select().from(schema.workerJobs);
		expect(jobs).toHaveLength(1);
		expect(jobs[0]).toMatchObject({
			workerId: "library-scan",
			status: "pending",
			priority: LIBRARY_SCAN_PRIORITY,
			dedupeKey: "library-1:all",
			referenceType: "library",
			referenceId: "library-1",
		});
	});
});

describe("library scan application task", () => {
	test("skips curator-blocked paths before enqueueing ingest", async () => {
		const { dependencies, ingested } = createHarness({
			scanResult: {
				filePaths: ["/media/blocked/a.mkv", "/media/keep.mkv"],
				newFilePaths: ["/media/blocked/a.mkv", "/media/keep.mkv"],
				changedMediaFileIds: [],
				removedFilePaths: [],
			},
		});
		await db.client().insert(schema.libraries).values({ id: "library-1", name: "Movies", type: "movies" });
		await db.client().insert(schema.scanBlockedPaths).values({ libraryId: "library-1", path: "/media/blocked" });

		await scanLibraryTask({ libraryId: "library-1", paths: ["/media"] }, { correlationId: "scan-blocked" }, dependencies);

		expect(ingested).toEqual(["/media/keep.mkv"]);
	});

	test("keeps scan orchestration independent from worker runtime", async () => {
		const { dependencies, events } = createHarness();

		await expect(
			scanLibraryTask({ libraryId: "library-1", paths: ["/media"] }, { correlationId: "scan-1" }, dependencies),
		).resolves.toEqual({
			libraryId: "library-1",
			scannedFiles: 0,
			createdFiles: 0,
			existingFiles: 0,
			removedFiles: 0,
			failedFiles: 0,
			analyzedFiles: 0,
			summary: { total: 0, analyzed: 0, changed: 0, skipped: 0 },
		});

		expect(events).toEqual([
			"started",
			"scan:movie:/media",
			// The checkpoint is written once, before enqueueing; the per-chunk
			// progress writes do not rewrite it.
			"checkpoint",
			"checkpoint-cleared",
			"completed:errors=0",
			"notified:library-1:Movies",
			"subtitle-preextract",
		]);
	});

	test("recomputes an interrupted scan from disk instead of resuming the stale list", async () => {
		const { dependencies, events, checkpoints, ingested } = createHarness({
			scanResult: {
				filePaths: ["/media/a.mkv", "/media/b.mkv", "/media/c.mkv"],
				newFilePaths: ["/media/a.mkv", "/media/b.mkv", "/media/c.mkv"],
				changedMediaFileIds: [],
				removedFilePaths: [],
			},
		});
		checkpoints.set("library-1", {
			pathsSignature: "/media",
			scannedFiles: 2,
			newFilePaths: ["/media/a.mkv", "/media/b.mkv"],
			changedMediaFileIds: [],
			ingestCursor: 1,
			refreshCursor: 0,
		});

		await expect(
			scanLibraryTask({ libraryId: "library-1", paths: ["/media"] }, { correlationId: "scan-2" }, dependencies),
		).resolves.toEqual({
			libraryId: "library-1",
			scannedFiles: 3,
			createdFiles: 3,
			existingFiles: 0,
			removedFiles: 0,
			failedFiles: 0,
			analyzedFiles: 3,
			summary: { total: 3, analyzed: 3, changed: 3, skipped: 0 },
		});

		// The stale checkpoint is discarded and the fresh disk diff drives the
		// enqueue — a file added after the interruption is included.
		expect(ingested).toEqual(["/media/a.mkv", "/media/b.mkv", "/media/c.mkv"]);
		expect(events).toEqual([
			"started",
			"checkpoint-cleared",
			"scan:movie:/media",
			"checkpoint",
			"checkpoint-cleared",
			"completed:errors=0",
			"notified:library-1:Movies",
			"subtitle-preextract",
		]);
	});
});

describe("library scan mode", () => {
	const scanResult = {
		filePaths: ["/media/new.mkv", "/media/changed.mkv", "/media/same.mkv"],
		newFilePaths: ["/media/new.mkv"],
		changedMediaFileIds: ["media-changed"],
		unchangedFilePaths: ["/media/same.mkv"],
		removedFilePaths: [],
	};

	test("an incremental scan skips unchanged files and reports literal counts", async () => {
		const { dependencies, ingested, refreshed } = createHarness({ scanResult, mode: "incremental" });

		await expect(
			scanLibraryTask({ libraryId: "library-1", paths: ["/media"] }, { correlationId: "scan-incremental" }, dependencies),
		).resolves.toMatchObject({
			// The terminal counters come from D1b-ext's persisted progress, while
			// summary.analyzed counts only the files this mode actually re-probed.
			analyzedFiles: 3,
			failedFiles: 0,
			summary: { total: 3, analyzed: 2, changed: 2, skipped: 1 },
		});
		expect(ingested).toEqual(["/media/new.mkv"]);
		expect(refreshed).toEqual(["media-changed"]);
	});

	test("an incremental scan reports failed files from progress alongside skipped files", async () => {
		const { dependencies, progress } = createHarness({ scanResult, mode: "incremental", failedFileCount: 2 });

		const result = await scanLibraryTask(
			{ libraryId: "library-1", paths: ["/media"] },
			{ correlationId: "scan-failed-files" },
			dependencies,
		);

		expect(result).toMatchObject({
			analyzedFiles: 3,
			failedFiles: 2,
			summary: { total: 3, analyzed: 2, changed: 2, skipped: 1 },
		});
		expect(progress.at(-1)).toMatchObject({ phase: "completed", failedFiles: 2, skippedFiles: 0 });
	});

	test("a full scan re-probes every discovered file and skips none", async () => {
		const { dependencies, ingested, refreshed } = createHarness({ scanResult, mode: "full" });

		await expect(
			scanLibraryTask({ libraryId: "library-1", paths: ["/media"] }, { correlationId: "scan-full" }, dependencies),
		).resolves.toMatchObject({
			analyzedFiles: 3,
			summary: { total: 3, analyzed: 3, changed: 2, skipped: 0 },
		});
		expect(ingested).toEqual(["/media/new.mkv", "/media/changed.mkv", "/media/same.mkv"]);
		expect(refreshed).toEqual([]);
	});

	test("an unset scan mode uses the configured scanning.scanMode setting", async () => {
		systemSettingsStore.setRuntimeValue("scanning.scanMode", "incremental");
		const withSetting = createHarness({ scanResult });
		withSetting.dependencies.getScanMode = () => serverConfig.scanning.scanMode;

		await expect(
			scanLibraryTask({ libraryId: "library-1", paths: ["/media"] }, { correlationId: "scan-setting" }, withSetting.dependencies),
		).resolves.toMatchObject({ summary: { total: 3, analyzed: 2, changed: 2, skipped: 1 } });
		expect(withSetting.ingested).toEqual(["/media/new.mkv"]);
	});
});

describe("library scan bulk notification", () => {
	test("reports the whole disk diff to the notification gate in one call", async () => {
		const { dependencies } = createHarness({
			scanResult: {
				filePaths: ["/media/a.mkv", "/media/b.mkv", "/media/c.mkv"],
				newFilePaths: ["/media/a.mkv", "/media/b.mkv", "/media/c.mkv"],
				changedMediaFileIds: ["media-1", "media-2"],
				removedFilePaths: [],
			},
		});
		const notices: Array<{
			libraryId: string;
			libraryTitle?: string | undefined;
			newFilePaths: readonly string[];
			changedMediaFileIds: readonly string[];
		}> = [];
		dependencies.notifyLibraryChanges = (input) => {
			notices.push(input);

			return Promise.resolve();
		};

		await scanLibraryTask({ libraryId: "library-1" }, { correlationId: "scan-bulk" }, dependencies);

		expect(notices).toEqual([
			{
				libraryId: "library-1",
				libraryTitle: "Movies",
				newFilePaths: ["/media/a.mkv", "/media/b.mkv", "/media/c.mkv"],
				changedMediaFileIds: ["media-1", "media-2"],
			},
		]);
	});
});

describe("library scan removals and interruption", () => {
	test("reports the files the scan removed", async () => {
		const { dependencies } = createHarness({
			scanResult: {
				filePaths: ["/media/a", "/media/b"],
				newFilePaths: [],
				changedMediaFileIds: [],
				removedFilePaths: ["/media/old.mkv"],
			},
		});

		await expect(
			scanLibraryTask({ libraryId: "library-1", paths: ["/media"] }, { correlationId: "scan-removed" }, dependencies),
		).resolves.toMatchObject({
			scannedFiles: 2,
			createdFiles: 0,
			existingFiles: 2,
			removedFiles: 1,
		});
	});

	test("an abort mid-enqueue keeps the checkpoint for interruption detection", async () => {
		const first = createHarness({
			scanResult: {
				filePaths: ["/media/a", "/media/b", "/media/c"],
				newFilePaths: ["/media/a", "/media/b", "/media/c"],
				changedMediaFileIds: [],
				removedFilePaths: [],
			},
			failIngestAt: 1,
		});

		await expect(
			scanLibraryTask({ libraryId: "library-1", paths: ["/media"] }, { correlationId: "scan-3" }, first.dependencies),
		).rejects.toMatchObject({ code: "scan.failed", cause: first.enqueueFailure });
		expect(first.events).toContain("completed:errors=1");
		// The checkpoint survives the abort and signals the interruption to the
		// next scan, which recomputes the workload from disk. It is written once
		// before enqueueing and never advanced per chunk, so its cursors stay at
		// the initial values.
		const survived = first.checkpoints.get("library-1");
		expect(survived?.pathsSignature).toBe("/media");
		expect(survived?.newFilePaths).toEqual(["/media/a", "/media/b", "/media/c"]);

		// Any leftover checkpoint is dropped and the fresh diff is enqueued.
		const second = createHarness({
			scanResult: { filePaths: ["/movies/x"], newFilePaths: ["/movies/x"], changedMediaFileIds: [], removedFilePaths: [] },
		});
		second.checkpoints.set("library-1", {
			pathsSignature: "/media",
			scannedFiles: 3,
			newFilePaths: ["/media/a", "/media/b", "/media/c"],
			changedMediaFileIds: [],
			ingestCursor: 1,
			refreshCursor: 0,
		});
		await scanLibraryTask({ libraryId: "library-1", paths: ["/movies"] }, { correlationId: "scan-4" }, second.dependencies);
		expect(second.ingested).toEqual(["/movies/x"]);
		expect(second.checkpoints.has("library-1")).toBe(false);
	});

	test("recomputes the workload when a stale checkpoint claims its cursors finished", async () => {
		const { dependencies, checkpoints, ingested, refreshed } = createHarness({
			scanResult: {
				filePaths: ["/media/a.mkv", "/media/b.mkv", "/media/c.mkv"],
				newFilePaths: ["/media/a.mkv", "/media/b.mkv", "/media/c.mkv"],
				changedMediaFileIds: ["media-1"],
				unchangedFilePaths: [],
				removedFilePaths: [],
			},
			mode: "incremental",
		});
		checkpoints.set("library-1", {
			pathsSignature: "/media",
			scannedFiles: 2,
			newFilePaths: ["/media/old-a.mkv", "/media/old-b.mkv"],
			changedMediaFileIds: ["media-old"],
			ingestCursor: 2,
			refreshCursor: 1,
		});

		const result = await scanLibraryTask({ libraryId: "library-1", paths: ["/media"] }, { correlationId: "scan-stale-full" }, dependencies);

		// Both stale cursors sit at the end of their lists, yet the fresh disk
		// diff drives both enqueue lists in full.
		expect(ingested).toEqual(["/media/a.mkv", "/media/b.mkv", "/media/c.mkv"]);
		expect(refreshed).toEqual(["media-1"]);
		expect(result).toMatchObject({
			scannedFiles: 3,
			createdFiles: 3,
			summary: { total: 3, analyzed: 4, changed: 4, skipped: 0 },
		});
		expect(checkpoints.has("library-1")).toBe(false);
	});
});

describe("library scan enqueue progress", () => {
	test("reports the enqueue progress after each saved chunk", async () => {
		const { dependencies, ingested, refreshed } = createHarness({
			scanResult: {
				filePaths: ["/media/a", "/media/b", "/media/c"],
				newFilePaths: ["/media/a", "/media/b", "/media/c"],
				changedMediaFileIds: ["media-1", "media-2"],
				removedFilePaths: [],
			},
			// The two enqueue phases only both run in incremental mode.
			mode: "incremental",
		});
		dependencies.enqueueMediaFileIngestBatch = (entries) => {
			for (const entry of entries) ingested.push(entry.filePath);

			return Promise.resolve({ id: "ingest-batch" });
		};
		dependencies.enqueueMediaFileRefreshBatch = (mediaFileIds) => {
			for (const mediaFileId of mediaFileIds) refreshed.push(mediaFileId);

			return Promise.resolve({ id: "refresh-batch" });
		};
		const progress: number[] = [];

		await scanLibraryTask(
			{ libraryId: "library-1", paths: ["/media"] },
			{
				correlationId: "scan-6",
				updateProgress: (percent) => {
					progress.push(percent);

					return Promise.resolve();
				},
			},
			dependencies,
		);

		// Five files are queued in total: the three ingests first (3 of 5), then the two refreshes (5 of 5).
		expect(progress).toEqual([60, 100]);
	});

	test("prefers the batched enqueue and writes the checkpoint once before enqueueing", async () => {
		const { dependencies, events, checkpoints, ingested, refreshed } = createHarness({
			scanResult: {
				filePaths: ["/media/a", "/media/b", "/media/c"],
				newFilePaths: ["/media/a", "/media/b", "/media/c"],
				changedMediaFileIds: ["media-1", "media-2"],
				removedFilePaths: [],
			},
			// The two enqueue phases only both run in incremental mode.
			mode: "incremental",
		});
		const ingestBatches: string[][] = [];
		const refreshBatches: string[][] = [];
		dependencies.enqueueMediaFileIngestBatch = (entries) => {
			ingestBatches.push(entries.map((entry) => entry.filePath));
			for (const entry of entries) ingested.push(entry.filePath);

			return Promise.resolve({ id: `ingest-batch-${ingestBatches.length}` });
		};
		dependencies.enqueueMediaFileRefreshBatch = (mediaFileIds) => {
			refreshBatches.push([...mediaFileIds]);
			for (const mediaFileId of mediaFileIds) refreshed.push(mediaFileId);

			return Promise.resolve({ id: `refresh-batch-${refreshBatches.length}` });
		};
		await scanLibraryTask({ libraryId: "library-1", paths: ["/media"] }, { correlationId: "scan-5" }, dependencies);

		// The batch path handled every item; the per-item fallback stayed unused.
		// Exactly one checkpoint write precedes both enqueue lists — neither list
		// rewrites it per chunk.
		expect(ingestBatches).toEqual([["/media/a", "/media/b", "/media/c"]]);
		expect(refreshBatches).toEqual([["media-1", "media-2"]]);
		expect(ingested).toEqual(["/media/a", "/media/b", "/media/c"]);
		expect(refreshed).toEqual(["media-1", "media-2"]);
		expect(events).toEqual([
			"started",
			"scan:movie:/media",
			"checkpoint",
			"checkpoint-cleared",
			"completed:errors=0",
			"notified:library-1:Movies",
			"subtitle-preextract",
		]);
		expect(checkpoints.has("library-1")).toBe(false);
	});
});

describe("library scan enqueue chunk boundaries", () => {
	test("enqueues every discovered file once in 500-file batches and writes its checkpoint once", async () => {
		const rows = [
			{ count: 0, batches: [] as number[], first: null, last: null },
			{ count: 1, batches: [1], first: "/media/f-00001.mkv", last: "/media/f-00001.mkv" },
			{ count: 499, batches: [499], first: "/media/f-00001.mkv", last: "/media/f-00499.mkv" },
			{ count: 500, batches: [500], first: "/media/f-00001.mkv", last: "/media/f-00500.mkv" },
			{ count: 501, batches: [500, 1], first: "/media/f-00001.mkv", last: "/media/f-00501.mkv" },
		];
		for (const row of rows) {
			const filePaths = Array.from({ length: row.count }, (_, index) => `/media/f-${String(index + 1).padStart(5, "0")}.mkv`);
			const { dependencies, events, checkpoints, ingested } = createHarness({
				scanResult: { filePaths, newFilePaths: filePaths, changedMediaFileIds: [], removedFilePaths: [] },
				mode: "incremental",
			});
			const batchSizes: number[] = [];
			dependencies.enqueueMediaFileIngestBatch = (entries) => {
				batchSizes.push(entries.length);
				for (const entry of entries) ingested.push(entry.filePath);

				return Promise.resolve({ id: "ingest-batch" });
			};

			const result = await scanLibraryTask(
				{ libraryId: "library-1", paths: ["/media"] },
				{ correlationId: `scan-chunks-${row.count}` },
				dependencies,
			);

			expect(batchSizes).toEqual(row.batches);
			expect(ingested).toEqual(filePaths);
			expect(ingested.at(0) ?? null).toBe(row.first);
			expect(ingested.at(-1) ?? null).toBe(row.last);
			expect(result).toMatchObject({
				scannedFiles: row.count,
				createdFiles: row.count,
				summary: { total: row.count, analyzed: row.count, changed: row.count, skipped: 0 },
			});
			// One checkpoint write for the whole scan, cleared at the end —
			// chunk boundaries add progress writes, never checkpoint writes.
			expect(events.filter((event) => event === "checkpoint")).toEqual(["checkpoint"]);
			expect(checkpoints.has("library-1")).toBe(false);
		}
	});
});

describe("library scan realtime notifications", () => {
	test("announces the start of a library scan once per scan", async () => {
		const { dependencies, startedNotifications } = createHarness({
			scanResult: {
				filePaths: ["/media/a.mkv"],
				newFilePaths: ["/media/a.mkv"],
				changedMediaFileIds: [],
				removedFilePaths: [],
			},
		});

		await scanLibraryTask({ libraryId: "library-1", paths: ["/media"] }, { correlationId: "scan-started-frame" }, dependencies);

		expect(startedNotifications).toEqual([{ libraryId: "library-1", libraryTitle: "Movies" }]);
	});

	test("reports each whole enqueue percent of a library scan", async () => {
		const { dependencies, progressNotifications } = createHarness({
			scanResult: {
				filePaths: ["/media/a", "/media/b", "/media/c"],
				newFilePaths: ["/media/a", "/media/b", "/media/c"],
				changedMediaFileIds: ["media-1", "media-2"],
				removedFilePaths: [],
			},
			mode: "incremental",
		});

		await scanLibraryTask({ libraryId: "library-1", paths: ["/media"] }, { correlationId: "scan-progress-frames" }, dependencies);

		expect(progressNotifications).toEqual([
			{ libraryId: "library-1", percent: 60 },
			{ libraryId: "library-1", percent: 100 },
		]);
	});

	test("reports a whole percent only once when the last enqueue phase is empty", async () => {
		const { dependencies, progressNotifications } = createHarness({
			scanResult: {
				filePaths: ["/media/a.mkv"],
				newFilePaths: ["/media/a.mkv"],
				changedMediaFileIds: [],
				removedFilePaths: [],
			},
			mode: "incremental",
		});

		await scanLibraryTask({ libraryId: "library-1", paths: ["/media"] }, { correlationId: "scan-progress-suppressed" }, dependencies);

		expect(progressNotifications).toEqual([{ libraryId: "library-1", percent: 100 }]);
	});
});

describe("library scan phase and counters", () => {
	test("writes discovering, enqueueing and completed phases in bounded batches with the final counters", async () => {
		const { dependencies, progress } = createHarness({
			scanResult: {
				filePaths: ["/media/a.mkv", "/media/b.mkv", "/media/c.mkv", "/media/d.mkv", "/media/e.mkv"],
				newFilePaths: ["/media/a.mkv", "/media/b.mkv"],
				changedMediaFileIds: ["media-c"],
				removedFilePaths: [],
			},
			// The counters track the two enqueue lists, which only both run in incremental mode.
			mode: "incremental",
			failedFileCount: 1,
		});

		const result = await scanLibraryTask({ libraryId: "library-1" }, { correlationId: "scan-progress" }, dependencies);

		// Five files, three of them changed, one failed and one skipped — one
		// discovery write, one enqueue write, one per enqueue list and the terminal one.
		expect(progress).toEqual([
			{ phase: "discovering", totalFiles: 0, analyzedFiles: 0, changedFiles: 0, skippedFiles: 0, failedFiles: 0 },
			{ phase: "enqueueing", totalFiles: 5, analyzedFiles: 5, changedFiles: 0, skippedFiles: 4, failedFiles: 1 },
			{ phase: "enqueueing", totalFiles: 5, analyzedFiles: 5, changedFiles: 2, skippedFiles: 2, failedFiles: 1 },
			{ phase: "enqueueing", totalFiles: 5, analyzedFiles: 5, changedFiles: 3, skippedFiles: 1, failedFiles: 1 },
			{ phase: "completed", totalFiles: 5, analyzedFiles: 5, changedFiles: 3, skippedFiles: 1, failedFiles: 1 },
		]);
		expect(result).toMatchObject({ analyzedFiles: 5, failedFiles: 1 });
	});

	test("records a failed terminal phase when an enqueue fails", async () => {
		const { dependencies, progress } = createHarness({
			scanResult: {
				filePaths: ["/media/a.mkv", "/media/b.mkv", "/media/c.mkv"],
				newFilePaths: ["/media/a.mkv", "/media/b.mkv", "/media/c.mkv"],
				changedMediaFileIds: [],
				removedFilePaths: [],
			},
			failIngestAt: 1,
		});

		await expect(scanLibraryTask({ libraryId: "library-1" }, { correlationId: "scan-failed" }, dependencies)).rejects.toMatchObject({
			code: "scan.failed",
		});
		expect(progress.at(-1)).toEqual({
			phase: "failed",
			totalFiles: 3,
			analyzedFiles: 3,
			changedFiles: 0,
			skippedFiles: 3,
			failedFiles: 0,
		});
	});

	test("records a cancelled terminal phase when the scan is aborted", async () => {
		const { dependencies, progress } = createHarness();
		const controller = new AbortController();
		controller.abort();

		await expect(
			scanLibraryTask({ libraryId: "library-1" }, { correlationId: "scan-cancelled", signal: controller.signal }, dependencies),
		).rejects.toMatchObject({ code: "scan.failed" });
		expect(progress).toEqual([{ phase: "cancelled", totalFiles: 0, analyzedFiles: 0, changedFiles: 0, skippedFiles: 0, failedFiles: 0 }]);
	});
});

describe("library scan deadline", () => {
	test("stops a slow discovery at the deadline with literal elapsed time and counters", async () => {
		const { dependencies, events, progress } = createHarness({ scanTimeoutMinutes: 10 });
		let clock = 1_000_000;
		dependencies.now = () => clock;
		dependencies.scanPaths = () => {
			clock += 10 * MINUTE;

			return Promise.reject(new Error("discovery was still running at the deadline"));
		};
		const warnings: Array<{ message: string; meta?: Record<string, unknown> | undefined }> = [];

		const result = await scanLibraryTask(
			{ libraryId: "library-1" },
			{ correlationId: "scan-timeout-discovery", logger: warningLogger(warnings) },
			dependencies,
		);

		expect(result).toMatchObject({
			libraryId: "library-1",
			scannedFiles: 0,
			timedOut: true,
			elapsedMs: 600_000,
			summary: { total: 0, analyzed: 0, changed: 0, skipped: 0 },
		});
		expect(progress.at(-1)).toEqual({
			phase: "timed_out",
			totalFiles: 0,
			analyzedFiles: 0,
			changedFiles: 0,
			skippedFiles: 0,
			failedFiles: 0,
		});
		expect(events).toContain("completed:errors=1");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toMatchObject({ message: "Library scan reached its per-library deadline" });
		expect(warnings[0]?.meta).toMatchObject({ scanTimeoutMinutes: 10, elapsedMs: 600_000, phase: "timed_out" });
	});

	test("stops enqueueing at the deadline and keeps the checkpoint for already queued work", async () => {
		const filePaths = Array.from({ length: 501 }, (_, index) => `/media/${index}.mkv`);
		const { dependencies, checkpoints, events, ingested, progress } = createHarness({
			scanResult: { filePaths, newFilePaths: filePaths, changedMediaFileIds: [], removedFilePaths: [] },
			scanTimeoutMinutes: 5,
		});
		let clock = 2_000_000;
		dependencies.now = () => clock;
		dependencies.enqueueMediaFileIngestBatch = (entries) => {
			for (const entry of entries) ingested.push(entry.filePath);
			clock += 5 * MINUTE;

			return Promise.resolve({ id: "ingest-batch" });
		};

		const result = await scanLibraryTask(
			{ libraryId: "library-1", paths: ["/media"] },
			{ correlationId: "scan-timeout-enqueue" },
			dependencies,
		);

		// One 500-file chunk reached the queue; the 501st file was never enqueued,
		// and nothing cancelled the work that was already handed over.
		expect(result).toMatchObject({ timedOut: true, elapsedMs: 300_000, scannedFiles: 501, createdFiles: 500 });
		expect(ingested).toHaveLength(500);
		expect(progress.at(-1)).toEqual({
			phase: "timed_out",
			totalFiles: 501,
			analyzedFiles: 501,
			changedFiles: 500,
			skippedFiles: 1,
			failedFiles: 0,
		});
		// The surviving checkpoint is the one written before enqueueing: full
		// lists, initial cursors. The next scan detects the interruption from
		// its presence and recomputes the workload from disk.
		expect(checkpoints.get("library-1")).toMatchObject({
			pathsSignature: "/media",
			scannedFiles: 501,
			ingestCursor: 0,
			refreshCursor: 0,
		});
		expect(checkpoints.get("library-1")?.newFilePaths).toHaveLength(501);
		expect(events).not.toContain("checkpoint-cleared");
		expect(events).toContain("completed:errors=1");
	});

	test("treats null and zero timeouts as the unbounded server default", async () => {
		for (const scanTimeoutMinutes of [null, 0]) {
			const { dependencies, progress, ingested } = createHarness({
				scanResult: {
					filePaths: ["/media/a.mkv"],
					newFilePaths: ["/media/a.mkv"],
					changedMediaFileIds: [],
					removedFilePaths: [],
				},
				scanTimeoutMinutes,
			});
			let clock = 3_000_000;
			dependencies.now = () => clock;
			dependencies.scanPaths = (_libraryId, _type) => {
				clock += 10 * MINUTE;

				return Promise.resolve({
					filePaths: ["/media/a.mkv"],
					newFilePaths: ["/media/a.mkv"],
					changedMediaFileIds: [],
					unchangedFilePaths: [],
					removedFilePaths: [],
					incompleteRoots: [],
				});
			};

			const result = await scanLibraryTask({ libraryId: "library-1", paths: ["/media"] }, { correlationId: "scan-default" }, dependencies);

			expect(result).toMatchObject({ scannedFiles: 1, createdFiles: 1 });
			expect(result.timedOut).toBeUndefined();
			expect(progress.at(-1)?.phase).toBe("completed");
			expect(ingested).toEqual(["/media/a.mkv"]);
		}
	});
});

describe("library scan watcher changes", () => {
	const watcherScanResult = {
		filePaths: ["/media/new.mkv", "/media/changed.mkv", "/media/same.mkv"],
		newFilePaths: ["/media/new.mkv"],
		changedMediaFileIds: ["media-changed"],
		unchangedFilePaths: ["/media/same.mkv"],
		removedFilePaths: [],
	};

	test("enqueues only the changed files even when the configured mode is full", async () => {
		const { dependencies, ingested, refreshed, changedPathScans } = createHarness({ mode: "full", scanResult: watcherScanResult });

		const result = await scanLibraryTask(
			{ libraryId: "library-1", paths: ["/media"], changedPaths: ["/media/new.mkv"] },
			{ correlationId: "scan-watcher" },
			dependencies,
		);

		expect(result.summary).toEqual({ total: 3, analyzed: 2, changed: 2, skipped: 1 });
		expect(ingested).toEqual(["/media/new.mkv"]);
		expect(refreshed).toEqual(["media-changed"]);
		expect(changedPathScans).toEqual([["/media/new.mkv"]]);
	});

	test("leaves untouched findings alone during a changed-path scan", async () => {
		const { dependencies, getPruneCount } = createHarness({ scanResult: watcherScanResult });

		await scanLibraryTask(
			{ libraryId: "library-1", paths: ["/media"], changedPaths: ["/media/new.mkv"] },
			{ correlationId: "scan-watcher-findings" },
			dependencies,
		);

		expect(getPruneCount()).toBe(0);
	});

	test("keeps pruning stale findings on a full path scan", async () => {
		const { dependencies, getPruneCount } = createHarness({ scanResult: watcherScanResult });

		await scanLibraryTask({ libraryId: "library-1", paths: ["/media"] }, { correlationId: "scan-full-findings" }, dependencies);

		expect(getPruneCount()).toBe(1);
	});

	test("prunes findings only under completely listed roots and reports the partial scan", async () => {
		const { dependencies, prunedRoots } = createHarness({
			scanResult: {
				filePaths: ["/media/good/a.mkv"],
				newFilePaths: ["/media/good/a.mkv"],
				changedMediaFileIds: [],
				removedFilePaths: [],
				incompleteRoots: ["/media/dead"],
			},
		});

		const result = await scanLibraryTask(
			{ libraryId: "library-1", paths: ["/media/good", "/media/dead"] },
			{ correlationId: "scan-partial-findings" },
			dependencies,
		);

		expect(prunedRoots).toEqual([["/media/good"]]);
		expect(result.incompleteRoots).toEqual(["/media/dead"]);
	});
});
