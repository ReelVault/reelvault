import type { ScanMode } from "@/config/definitions/scanning.definitions";
import { serverConfig } from "@/config/server/server.config";
import { LIBRARY_SCAN_PRIORITY, MINUTE } from "@/config/server/server.constants";
import { LIBRARY_SCAN_WORKER_ID } from "@/config/worker-ids.utils";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { scannerService } from "@/modules/scanner/scanner.service";
import type { LibraryType } from "@/modules/scanner/scanner.types";
import { librariesRepository } from "@/repositories/libraries.repository";
import { mediaRepository } from "@/repositories/media-files.repository";
import { scanBlockedPathsRepository } from "@/repositories/scan-blocked-paths.repository";
import { scanFindingsRepository } from "@/repositories/scan-findings.repository";
import { type ScanCheckpoint, scanStateRepository } from "@/repositories/scan-state.repository";
import { EMPTY_SCAN_PROGRESS, type ScanProgress } from "@/repositories/worker-operation/scan-progress.types";
import { workerOperationRepository } from "@/repositories/worker-operation.repository";
import { buildLibraryScanDedupeKey } from "@/services/libraries/scans/scan-dedupe.utils";
import { mediaFileRefreshService } from "@/services/media/media-files/refresh-media-file.operation";
import { type LibraryChangeInput, libraryChangeNotificationService } from "@/services/notifications/library-change-notification.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { throwIfAborted } from "@/utils/cancellation.utils";
import { KeyedMutex } from "@/utils/concurrency.utils";
import { assertFound, toDomainError } from "@/utils/domain.errors";
import type { LocalLibraryWithRelations } from "@/utils/library.types";
import { mapLibraryType } from "@/utils/media-metadata.utils";
import { detachCatching } from "@/utils/promise.utils";
import type { ApplicationContext, TaskSchedulingOptions } from "@/utils/task-context.types";
import type { MediaFileIngestData } from "@/workers/definitions/media/media-file-ingest/media-file-ingest.types";
import { enqueueManyMediaFileIngest, enqueueMediaFileIngest } from "@/workers/definitions/media/media-file-ingest.worker";
import { enqueueMediaFileRefreshBatch } from "@/workers/definitions/media/media-file-refresh-batch.service";
import { enqueueSubtitlePreExtraction } from "@/workers/definitions/system/subtitle-preextract.worker";
import { enqueueInBatches } from "@/workers/utils/batch-enqueue.utils";
import { toApplicationContext } from "@/workers/utils/task-context.mapper";
import { toTaskSchedulingOptions } from "@/workers/utils/task-scheduling.mapper";
import { workerService } from "@/workers/worker.service";
import { createWorkerDefinition, type WorkerEnqueueOptions } from "@/workers/worker.types";

export interface LibraryScanData {
	libraryId: string;
	paths?: string[] | undefined;
	pathId?: string | undefined;
}

export interface LibraryScanResults {
	libraryId: string;
	scannedFiles: number;
	createdFiles: number;
	existingFiles: number;
	removedFiles: number;
	failedFiles: number;
	analyzedFiles: number;
	/** Server-computed scan outcome; clients read these counts instead of deriving them. */
	summary: { total: number; analyzed: number; changed: number; skipped: number };
}

export interface LibraryScanSchedule {
	operationId?: string | undefined;
	taskId: string;
}

export interface LibraryScanTaskDependencies {
	findLibrary(libraryId: string): Promise<LocalLibraryWithRelations | undefined>;
	scanPaths(
		libraryId: string,
		type: LibraryType,
		paths: string[],
		signal?: AbortSignal,
	): Promise<{
		filePaths: string[];
		newFilePaths: string[];
		changedMediaFileIds: string[];
		unchangedFilePaths: string[];
		removedFilePaths: string[];
	}>;
	/** Live scan mode (default: the `scanning.scanMode` setting). */
	getScanMode(): ScanMode;
	enqueueMediaFileIngest(data: MediaFileIngestData, options?: TaskSchedulingOptions): Promise<{ id: string }>;
	enqueueMediaFileRefresh(mediaFileId: string, options?: TaskSchedulingOptions): Promise<unknown>;
	/** Optional batched variants — used preferentially to avoid one INSERT per file. */
	enqueueMediaFileIngestBatch?(entries: MediaFileIngestData[], options?: TaskSchedulingOptions): Promise<unknown>;
	enqueueMediaFileRefreshBatch?(mediaFileIds: string[], options?: TaskSchedulingOptions, signal?: AbortSignal): Promise<unknown>;
	/** Best-effort warm-up of text embedded subtitles once the scan has ingested its files. */
	enqueueSubtitlePreExtraction: () => Promise<void>;
	publishScanStarted(input: { libraryId: string; scanId: string; correlationId: string }): void;
	emitScanCompleted(input: { libraryId: string; scanId: string; errors: number; correlationId: string }): void;
	/** Pushes `library:scan:completed` to connected realtime clients (web/mobile UIs invalidate their catalog caches). */
	notifyScanCompleted(input: { libraryId: string; libraryTitle?: string }): void;
	/** Reports the whole disk diff to the notification gate as one bulk event. */
	notifyLibraryChanges?(input: LibraryChangeInput): Promise<void>;
	/**
	 * Interrupted-scan checkpoint: written during the enqueue phase and read on
	 * the next scan only to detect the interruption (and surface the pending
	 * counts) — the workload is always recomputed from disk, never resumed from
	 * the stale list.
	 */
	loadCheckpoint(libraryId: string): Promise<ScanCheckpoint | undefined>;
	saveCheckpoint(libraryId: string, checkpoint: ScanCheckpoint): Promise<void>;
	updateCheckpointCursors?(libraryId: string, cursors: { ingestCursor: number; refreshCursor: number }): Promise<void>;
	deleteCheckpoint(libraryId: string): Promise<void>;
	/** Drops findings for files inside the scanned roots that this scan no longer sees. */
	pruneScanFindings?(libraryId: string, scannedFilePaths: readonly string[], scannedRoots: readonly string[]): Promise<void>;
	/** Removes curator-blocked paths from the files a scan would ingest. */
	filterBlockedPaths?(libraryId: string, filePaths: readonly string[]): Promise<string[]>;
	/** Persists the phase and counters on the scan's worker operation. */
	updateScanProgress(operationId: string, progress: ScanProgress): Promise<void>;
	/** Files currently recorded as un-ingestable for this library — the scan's failed count. */
	countFailedFiles(libraryId: string): Promise<number>;
}

const defaultDependencies: LibraryScanTaskDependencies = {
	findLibrary: (libraryId) => librariesRepository.findWithPaths(libraryId),
	scanPaths: (libraryId, type, paths, signal) => scannerService.scanPaths(libraryId, type, paths, signal),
	getScanMode: () => serverConfig.scanning.scanMode,
	enqueueMediaFileIngest: (data, options) => enqueueMediaFileIngest(data, options ?? {}),
	enqueueMediaFileRefresh: (mediaFileId, options) => mediaFileRefreshService.queue(mediaFileId, options),
	enqueueMediaFileIngestBatch: (entries, options) => enqueueManyMediaFileIngest(entries, options ?? {}),
	enqueueMediaFileRefreshBatch: async (mediaFileIds, options, signal) => {
		throwIfAborted(signal);
		const targets = await mediaRepository.findIdentitiesByIds(mediaFileIds);

		return enqueueMediaFileRefreshBatch(targets, options ?? {});
	},
	enqueueSubtitlePreExtraction,
	publishScanStarted: (input) => pluginEventBus.publish("library.scan.started", input),
	emitScanCompleted: (input) => pluginEventBus.publish("library.scan.completed", input),
	notifyScanCompleted: (input) => realtimeService.broadcast("library:scan:completed", input),
	notifyLibraryChanges: (input) => libraryChangeNotificationService.notifyChanges(input),
	loadCheckpoint: (libraryId) => scanStateRepository.get(libraryId),
	saveCheckpoint: (libraryId, checkpoint) => scanStateRepository.set(libraryId, checkpoint),
	updateCheckpointCursors: (libraryId, cursors) => scanStateRepository.setCursors(libraryId, cursors),
	deleteCheckpoint: (libraryId) => scanStateRepository.delete(libraryId),
	pruneScanFindings: (libraryId, scannedFilePaths, scannedRoots) =>
		scanFindingsRepository.pruneStale(libraryId, scannedFilePaths, scannedRoots),
	filterBlockedPaths: (libraryId, filePaths) => scanBlockedPathsRepository.filterUnblocked(libraryId, filePaths),
	updateScanProgress: (operationId, progress) => workerOperationRepository.writeScanProgress(operationId, progress),
	countFailedFiles: (libraryId) => Promise.resolve(scanFindingsRepository.listWithCounts(libraryId).counts.active),
};

export interface LibraryScanOrchestration {
	operationId?: string | undefined;
	taskId?: string | undefined;
}

// ─── Worker Definition ────────────────────────────────────────────────────────

export const libraryScanWorker = createWorkerDefinition<LibraryScanData>(
	LIBRARY_SCAN_WORKER_ID,
	() => serverConfig.workers.definitions.libraryScan,
	async (context) =>
		await scanLibraryTask(context.data, toApplicationContext(context), defaultDependencies, {
			operationId: context.operationId,
			taskId: context.taskId,
		}),
);

// ─── Task Function ────────────────────────────────────────────────────────────

/**
 * Once the diff is known, the enqueue phase re-arms the stall guard with this
 * floor plus a per-item margin; every finished chunk buys another window, so
 * the timeout aborts only a genuinely stuck scan — never a big-but-progressing one.
 */
const ENQUEUE_TIMEOUT_FLOOR_MS = 30 * MINUTE;
const ENQUEUE_TIMEOUT_PER_ITEM_MS = 250;
const ENQUEUE_CHUNK_TIMEOUT_MS = 15 * MINUTE;

/** Serializes scans per library — a watcher-triggered scan must not interleave with a scheduled one. */
const libraryRunLock = new KeyedMutex();

export function scanLibraryTask(
	data: LibraryScanData,
	context: ApplicationContext,
	dependencies: LibraryScanTaskDependencies = defaultDependencies,
	orchestration: LibraryScanOrchestration = {},
): Promise<LibraryScanResults> {
	return libraryRunLock.runExclusive(data.libraryId, () => runScanLibraryTask(data, context, dependencies, orchestration));
}

/** Mutable scan progress — cursors advance as batches are enqueued and persisted. */
interface ScanEnqueueState {
	operationId: string;
	pathsSignature: string;
	scannedFiles: number;
	filePaths: string[];
	/** Full scans ingest every discovered path, minus the curator's blocks. */
	ingestFilePaths: string[];
	newFilePaths: string[];
	changedMediaFileIds: string[];
	unchangedFilePaths: string[];
	removedFilePaths: string[];
	ingestCursor: number;
	refreshCursor: number;
	/** Shared with the task so a terminal phase carries the last persisted counters. */
	progress: ScanProgress;
	/** Actual enqueue workload of this mode — the denominator for enqueue progress. */
	progressTotal: number;
}

interface ScanWork {
	operationId: string;
	libraryType: LibraryType;
	pathsToScan: string[];
	pathsSignature: string;
}

interface IngestScope {
	taskScheduling: TaskSchedulingOptions;
	context: ApplicationContext;
	dependencies: LibraryScanTaskDependencies;
}

interface RefreshScope extends IngestScope {
	targets: string[];
}

interface ChunkPlan<T> {
	items: readonly T[];
	cursor: number;
	setCursor: (cursor: number) => void;
	batch: ((chunk: T[]) => Promise<unknown>) | undefined;
	item: (entry: T) => Promise<unknown>;
	persist: () => Promise<void>;
}

/** Restores an interrupted scan's state or performs a fresh path scan and arms its checkpoint. */
async function resolveScanWorkload(
	data: LibraryScanData,
	work: ScanWork,
	context: ApplicationContext,
	dependencies: LibraryScanTaskDependencies,
	progress: ScanProgress,
): Promise<ScanEnqueueState> {
	const { libraryType, pathsToScan, pathsSignature, operationId } = work;
	Object.assign(progress, { phase: "discovering" });
	// awaits: sequential — the phase is persisted before any scan work starts
	await dependencies.updateScanProgress(operationId, progress);
	const checkpoint = await dependencies.loadCheckpoint(data.libraryId);
	if (checkpoint) {
		// An interrupted scan left a checkpoint. Its file list is stale by
		// definition — files added since the interruption are missing, and files the
		// interrupted run already enqueued are still listed — so recompute the
		// workload from disk instead of resuming the old list. The disk diff is
		// cheap and always current; ingest dedupe covers already-enqueued files.
		context.logger?.info("Interrupted library scan detected — recomputing the workload from disk", {
			libraryId: data.libraryId,
			pendingIngest: checkpoint.newFilePaths.length - checkpoint.ingestCursor,
			pendingRefresh: checkpoint.changedMediaFileIds.length - checkpoint.refreshCursor,
		});
		await dependencies.deleteCheckpoint(data.libraryId);
	}

	const scanResult = await dependencies.scanPaths(data.libraryId, libraryType, pathsToScan, context.signal);
	context.signal?.throwIfAborted();
	let ingestFilePaths = scanResult.filePaths;
	let newFilePaths = scanResult.newFilePaths;
	if (dependencies.filterBlockedPaths) {
		[ingestFilePaths, newFilePaths] = await Promise.all([
			dependencies.filterBlockedPaths(data.libraryId, scanResult.filePaths),
			dependencies.filterBlockedPaths(data.libraryId, scanResult.newFilePaths),
		]);
	}
	// awaits: sequential — findings are pruned before the checkpoint is saved
	await dependencies.pruneScanFindings?.(data.libraryId, scanResult.filePaths, pathsToScan);
	const failedFiles = await dependencies.countFailedFiles(data.libraryId);
	const totalFiles = scanResult.filePaths.length;
	Object.assign(progress, {
		phase: "enqueueing",
		totalFiles,
		analyzedFiles: totalFiles,
		changedFiles: 0,
		skippedFiles: Math.max(0, totalFiles - failedFiles),
		failedFiles,
	});
	// awaits: sequential — the enqueue phase is recorded before its checkpoint exists
	await dependencies.updateScanProgress(operationId, progress);
	// Checkpoint before the first enqueue — a later interruption is detectable.
	await dependencies.saveCheckpoint(data.libraryId, {
		pathsSignature,
		scannedFiles: scanResult.filePaths.length,
		newFilePaths,
		changedMediaFileIds: scanResult.changedMediaFileIds,
		ingestCursor: 0,
		refreshCursor: 0,
	});
	// Workload is now known — re-arm the stall guard for the enqueue phase.
	context.extendTimeout?.(
		ENQUEUE_TIMEOUT_FLOOR_MS + (newFilePaths.length + scanResult.changedMediaFileIds.length) * ENQUEUE_TIMEOUT_PER_ITEM_MS,
	);

	return {
		operationId,
		pathsSignature,
		scannedFiles: totalFiles,
		filePaths: scanResult.filePaths,
		ingestFilePaths,
		newFilePaths,
		changedMediaFileIds: scanResult.changedMediaFileIds,
		unchangedFilePaths: scanResult.unchangedFilePaths,
		removedFilePaths: scanResult.removedFilePaths,
		ingestCursor: 0,
		refreshCursor: 0,
		progress,
		progressTotal: 0,
	};
}

/** Only the cursors change per batch — rewriting the full path arrays each
 * time made checkpoint I/O quadratic in the file count. The enqueue progress
 * is reported right after each save. */
async function persistScanCursors(
	state: ScanEnqueueState,
	libraryId: string,
	dependencies: LibraryScanTaskDependencies,
	context: ApplicationContext,
): Promise<void> {
	if (dependencies.updateCheckpointCursors) {
		await dependencies.updateCheckpointCursors(libraryId, { ingestCursor: state.ingestCursor, refreshCursor: state.refreshCursor });
	} else {
		await dependencies.saveCheckpoint(libraryId, {
			pathsSignature: state.pathsSignature,
			scannedFiles: state.scannedFiles,
			newFilePaths: state.newFilePaths,
			changedMediaFileIds: state.changedMediaFileIds,
			ingestCursor: state.ingestCursor,
			refreshCursor: state.refreshCursor,
		});
	}
	const changedFiles = state.ingestCursor + state.refreshCursor;
	Object.assign(state.progress, {
		changedFiles,
		skippedFiles: Math.max(0, state.progress.analyzedFiles - changedFiles - state.progress.failedFiles),
	});
	// awaits: sequential — counters are persisted before the percent is reported
	await dependencies.updateScanProgress(state.operationId, state.progress);
	await reportEnqueueProgress(state, context);
}

/**
 * Percent of the enqueue workload already handed to the queues. Discovery has no
 * total yet, so a scan reports nothing until its enqueue phase starts.
 */
async function reportEnqueueProgress(state: ScanEnqueueState, context: ApplicationContext): Promise<void> {
	const total = state.progressTotal;
	if (total === 0) return;

	const done = state.ingestCursor + state.refreshCursor;
	await context.updateProgress?.(Math.min(100, Math.floor((done * 100) / total)));
}

/**
 * Enqueues one workload's remaining items in resumable batches. The batched
 * variant is used preferentially (per-item fan-out only for custom dependencies
 * — unbounded concurrent inserts lock up single-writer SQLite); the cursor is
 * persisted after each chunk and every finished chunk re-arms the stall guard.
 */
async function enqueueInChunks<T>(plan: ChunkPlan<T>, context: ApplicationContext): Promise<void> {
	const { items, cursor, setCursor, batch, item, persist } = plan;
	await enqueueInBatches({
		items,
		cursor,
		batch,
		item,
		signal: context.signal,
		onChunk: async (nextCursor) => {
			setCursor(nextCursor);
			await persist();
			context.extendTimeout?.(ENQUEUE_CHUNK_TIMEOUT_MS);
		},
	});
}

/** Enqueues new-file ingest work in resumable batches. */
async function enqueueIngestWork(
	state: ScanEnqueueState,
	data: LibraryScanData,
	libraryType: LibraryType,
	scope: IngestScope,
	targets: string[],
): Promise<void> {
	const { taskScheduling, context, dependencies } = scope;
	const enqueueBatch = dependencies.enqueueMediaFileIngestBatch?.bind(dependencies);
	let enqueueChunk: ((chunk: string[]) => Promise<unknown>) | undefined;
	if (enqueueBatch) {
		enqueueChunk = (chunk) =>
			enqueueBatch(
				chunk.map((filePath) => ({ libraryId: data.libraryId, libraryType, filePath })),
				taskScheduling,
			);
	}
	await enqueueInChunks(
		{
			items: targets,
			cursor: state.ingestCursor,
			setCursor: (cursor) => {
				state.ingestCursor = cursor;
			},
			batch: enqueueChunk,
			item: (filePath) => dependencies.enqueueMediaFileIngest({ libraryId: data.libraryId, libraryType, filePath }, taskScheduling),
			persist: () => persistScanCursors(state, data.libraryId, dependencies, context),
		},
		context,
	);
}

/** Enqueues technical-refresh work for changed files, mirroring the ingest batching. */
async function enqueueRefreshWork(state: ScanEnqueueState, data: LibraryScanData, scope: RefreshScope): Promise<void> {
	const { taskScheduling, context, dependencies, targets } = scope;
	const enqueueBatch = dependencies.enqueueMediaFileRefreshBatch?.bind(dependencies);
	await enqueueInChunks(
		{
			items: targets,
			cursor: state.refreshCursor,
			setCursor: (cursor) => {
				state.refreshCursor = cursor;
			},
			batch: enqueueBatch ? (chunk) => enqueueBatch(chunk, taskScheduling, context.signal) : undefined,
			item: (mediaFileId) => dependencies.enqueueMediaFileRefresh(mediaFileId, taskScheduling),
			persist: () => persistScanCursors(state, data.libraryId, dependencies, context),
		},
		context,
	);
}

async function runScanLibraryTask(
	data: LibraryScanData,
	context: ApplicationContext,
	dependencies: LibraryScanTaskDependencies,
	orchestration: LibraryScanOrchestration,
): Promise<LibraryScanResults> {
	const operationId = orchestration.operationId ?? context.operationId ?? context.correlationId ?? data.libraryId;
	const taskScheduling = toTaskSchedulingOptions(orchestration);
	// Shared with resolveScanWorkload so the terminal phase carries the last counters.
	const progress: ScanProgress = { ...EMPTY_SCAN_PROGRESS };
	try {
		context.signal?.throwIfAborted();
		dependencies.publishScanStarted({ libraryId: data.libraryId, scanId: operationId, correlationId: operationId });

		const library = await dependencies.findLibrary(data.libraryId);
		assertFound(library, "Library", data.libraryId);

		const pathsToScan = data.paths && data.paths.length > 0 ? data.paths : library.paths.map((p) => p.path);
		const pathsSignature = pathsToScan.join("\n");
		const libraryType: LibraryType = library.type === "local_videos" ? "local_video" : mapLibraryType(library.type);

		const state = await resolveScanWorkload(
			data,
			{ operationId, libraryType, pathsToScan, pathsSignature },
			context,
			dependencies,
			progress,
		);
		const mode = dependencies.getScanMode();
		// A full scan re-probes every discovered file; an incremental scan relies on
		// the size/mtime diff and re-probes only new and changed files.
		const isFull = mode === "full";
		const ingestTargets = isFull ? state.ingestFilePaths : state.newFilePaths;
		const refreshTargets = isFull ? [] : state.changedMediaFileIds;
		state.progressTotal = ingestTargets.length + refreshTargets.length;
		// awaits: sequential — the enqueue steps run in order; the digest is reported only after the checkpoint is cleared
		await enqueueIngestWork(state, data, libraryType, { taskScheduling, context, dependencies }, ingestTargets);
		await enqueueRefreshWork(state, data, { taskScheduling, context, dependencies, targets: refreshTargets });

		// Everything enqueued — the checkpoint has served its purpose.
		await dependencies.deleteCheckpoint(data.libraryId);
		await dependencies.updateScanProgress(operationId, { ...progress, phase: "completed" });
		await dependencies.notifyLibraryChanges?.({
			libraryId: data.libraryId,
			libraryTitle: library.name,
			newFilePaths: state.newFilePaths,
			changedMediaFileIds: state.changedMediaFileIds,
		});
		dependencies.emitScanCompleted({ libraryId: data.libraryId, scanId: operationId, errors: 0, correlationId: operationId });
		dependencies.notifyScanCompleted({ libraryId: data.libraryId, libraryTitle: library.name });
		detachCatching(dependencies.enqueueSubtitlePreExtraction());
		const changed = state.newFilePaths.length + state.changedMediaFileIds.length;
		const summary = {
			total: state.scannedFiles,
			analyzed: isFull ? state.scannedFiles : changed,
			changed,
			skipped: isFull ? 0 : state.unchangedFilePaths.length,
		};
		const result = {
			libraryId: data.libraryId,
			scannedFiles: state.scannedFiles,
			createdFiles: state.newFilePaths.length,
			existingFiles: state.scannedFiles - state.newFilePaths.length,
			removedFiles: state.removedFilePaths.length,
			failedFiles: progress.failedFiles,
			analyzedFiles: progress.analyzedFiles,
			summary,
		};
		context.logger?.info("Library scan tasks queued", {
			...result,
			scanMode: mode,
			queuedIngestTasks: ingestTargets.length,
			queuedRefreshTasks: refreshTargets.length,
		});

		return result;
	} catch (error) {
		// Emit even when aborted — downstream consumers must learn the scan ended
		// incomplete. A checkpoint persisted before the abort lets the next scan
		// of this library resume the enqueue phase instead of dropping it.
		try {
			const phase = context.signal?.aborted ? "cancelled" : "failed";
			await dependencies.updateScanProgress(operationId, { ...progress, phase });
			dependencies.emitScanCompleted({ libraryId: data.libraryId, scanId: operationId, errors: 1, correlationId: operationId });
			dependencies.notifyScanCompleted({ libraryId: data.libraryId });
		} catch (completionError) {
			context.logger?.error("Failed to publish failed library scan event", completionError, { libraryId: data.libraryId });
		}

		throw toDomainError(error, `Library scan failed: ${data.libraryId}`);
	}
}

// ─── Enqueue Function ─────────────────────────────────────────────────────────

export async function enqueueLibraryScan(
	data: LibraryScanData,
	options: WorkerEnqueueOptions = {},
	/** Override for catch-up scans that must not collide with the primary scan's key. */
	dedupeKey?: string,
): Promise<LibraryScanSchedule> {
	const task = await workerService.addItem(libraryScanWorker.id, data, {
		...options,
		priority: options.priority ?? LIBRARY_SCAN_PRIORITY,
		dedupeKey: dedupeKey ?? buildLibraryScanDedupeKey(data.libraryId, data.pathId),
		reference: { type: "library", id: data.libraryId },
	});

	return { operationId: task.operationId ?? undefined, taskId: task.id };
}
