import { MINUTE } from "@/config/server/server.constants";
import type { LibraryType } from "@/modules/scanner/scanner.types";
import type { ScanProgress } from "@/repositories/workers/worker-operation/scan-progress.types";
import type { ApplicationContext, TaskSchedulingOptions } from "@/utils/safe-execute/task-context.types";
import { enqueueInBatches } from "@/workers/utils/batch-enqueue.utils";
import type { CheckDeadline, LibraryScanData, LibraryScanTaskDependencies, ScanEnqueueState } from "./library-scan.types";

/**
 * Once the diff is known, the enqueue phase re-arms the stall guard with this
 * floor plus a per-item margin; every finished chunk buys another window, so
 * the timeout aborts only a genuinely stuck scan — never a big-but-progressing one.
 */
const ENQUEUE_TIMEOUT_FLOOR_MS = 30 * MINUTE;
const ENQUEUE_TIMEOUT_PER_ITEM_MS = 250;
const ENQUEUE_CHUNK_TIMEOUT_MS = 15 * MINUTE;

interface ScanWork {
	operationId: string;
	libraryType: LibraryType;
	pathsToScan: string[];
	pathsSignature: string;
	checkDeadline: CheckDeadline;
}

interface IngestScope {
	taskScheduling: TaskSchedulingOptions;
	context: ApplicationContext;
	dependencies: LibraryScanTaskDependencies;
	checkDeadline: CheckDeadline;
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
export async function resolveScanWorkload(
	data: LibraryScanData,
	work: ScanWork,
	context: ApplicationContext,
	dependencies: LibraryScanTaskDependencies,
	progress: ScanProgress,
): Promise<ScanEnqueueState> {
	const { libraryType, pathsToScan, pathsSignature, operationId, checkDeadline } = work;
	checkDeadline();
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
	checkDeadline();
	context.signal?.throwIfAborted();
	let ingestFilePaths = scanResult.filePaths;
	let newFilePaths = scanResult.newFilePaths;
	if (dependencies.filterBlockedPaths) {
		// The scanner collects new files from the same discovered set, so the
		// new-file list is a subset of filePaths and filtering it separately
		// only repeats the same per-path decision.
		ingestFilePaths = await dependencies.filterBlockedPaths(data.libraryId, scanResult.filePaths);
		const ingestSet = new Set(ingestFilePaths);
		newFilePaths = scanResult.newFilePaths.filter((filePath) => ingestSet.has(filePath));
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
	await reportEnqueueProgress(state, libraryId, dependencies, context);
}

/**
 * Percent of the enqueue workload already handed to the queues. Discovery has no
 * total yet, so a scan reports nothing until its enqueue phase starts. The
 * caller has just persisted the chunk's counters, so the realtime frame goes
 * out after the write; a whole percent already sent for this scan is not
 * re-sent when a chunk advances the workload by less than one percent.
 */
async function reportEnqueueProgress(
	state: ScanEnqueueState,
	libraryId: string,
	dependencies: LibraryScanTaskDependencies,
	context: ApplicationContext,
): Promise<void> {
	const total = state.progressTotal;
	if (total === 0) return;

	const done = state.ingestCursor + state.refreshCursor;
	const percent = Math.min(100, Math.floor((done * 100) / total));
	await context.updateProgress?.(percent);
	if (percent === state.lastNotifiedProgressPercent) return;

	state.lastNotifiedProgressPercent = percent;
	dependencies.notifyScanProgress({ libraryId, percent });
}

/**
 * Enqueues one workload's remaining items in resumable batches. The batched
 * variant is used preferentially (per-item fan-out only for custom dependencies
 * — unbounded concurrent inserts lock up single-writer SQLite); the cursor is
 * persisted after each chunk and every finished chunk re-arms the stall guard.
 */
async function enqueueInChunks<T>(plan: ChunkPlan<T>, context: ApplicationContext, checkDeadline: CheckDeadline): Promise<void> {
	const { items, cursor, setCursor, batch, item, persist } = plan;
	const guardedBatch = batch
		? (chunk: T[]) => {
				checkDeadline();

				return batch(chunk);
			}
		: undefined;
	await enqueueInBatches({
		items,
		cursor,
		batch: guardedBatch,
		item: async (entry) => {
			checkDeadline();

			return await item(entry);
		},
		signal: context.signal,
		onChunk: async (nextCursor) => {
			setCursor(nextCursor);
			await persist();
			context.extendTimeout?.(ENQUEUE_CHUNK_TIMEOUT_MS);
			checkDeadline();
		},
	});
}

/** Enqueues new-file ingest work in resumable batches. */
export async function enqueueIngestWork(
	state: ScanEnqueueState,
	data: LibraryScanData,
	libraryType: LibraryType,
	scope: IngestScope,
	targets: string[],
): Promise<void> {
	const { taskScheduling, context, dependencies, checkDeadline } = scope;
	const enqueueBatch = dependencies.enqueueMediaFileIngestBatch?.bind(dependencies);
	let enqueueChunk: ((chunk: string[]) => Promise<unknown>) | undefined;
	if (enqueueBatch) {
		enqueueChunk = (chunk) =>
			enqueueBatch(
				chunk.map((filePath) => ({ libraryId: data.libraryId, libraryType, filePath, fromFinding: true })),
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
			item: (filePath) =>
				dependencies.enqueueMediaFileIngest({ libraryId: data.libraryId, libraryType, filePath, fromFinding: true }, taskScheduling),
			persist: () => persistScanCursors(state, data.libraryId, dependencies, context),
		},
		context,
		checkDeadline,
	);
}

/** Enqueues technical-refresh work for changed files, mirroring the ingest batching. */
export async function enqueueRefreshWork(state: ScanEnqueueState, data: LibraryScanData, scope: RefreshScope): Promise<void> {
	const { taskScheduling, context, dependencies, targets, checkDeadline } = scope;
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
		checkDeadline,
	);
}
