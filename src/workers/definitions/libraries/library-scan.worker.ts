import type { ScanMode } from "@/config/definitions/scanning.definitions";
import { serverConfig } from "@/config/server/server.config";
import { LIBRARY_SCAN_PRIORITY } from "@/config/server/server.constants";
import { LIBRARY_SCAN_WORKER_ID } from "@/config/worker-ids.utils";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { scannerService } from "@/modules/scanner/scanner.service";
import type { LibraryType } from "@/modules/scanner/scanner.types";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { scanBlockedPathsRepository } from "@/repositories/libraries/scan-blocked-paths.repository";
import { scanFindingsRepository } from "@/repositories/libraries/scan-findings.repository";
import { scanStateRepository } from "@/repositories/libraries/scan-state.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import type { EnqueueManyOptions } from "@/repositories/workers/worker-jobs/intake.repository";
import { EMPTY_SCAN_PROGRESS, type ScanProgress } from "@/repositories/workers/worker-operation/scan-progress.types";
import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";
import { buildLibraryScanDedupeKey } from "@/services/libraries/scans/scan-dedupe.utils";
import { mediaFileRefreshService } from "@/services/media/media-files/refresh-media-file.operation";
import { libraryChangeNotificationService } from "@/services/notifications/core/library-change-notification.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { KeyedMutex } from "@/utils/async/concurrency.utils";
import { detachCatching } from "@/utils/async/promise.utils";
import { assertFound, toDomainError } from "@/utils/errors/domain.errors";
import { mapLibraryType } from "@/utils/media/media-metadata.utils";
import type { ApplicationContext } from "@/utils/safe-execute/task-context.types";
import { enqueueManyMediaFileIngest, enqueueMediaFileIngest } from "@/workers/definitions/media/media-file-ingest.worker";
import { enqueueMediaFileRefreshBatch } from "@/workers/definitions/media/media-file-refresh-batch.service";
import { enqueueSubtitlePreExtraction } from "@/workers/definitions/system/subtitle-preextract.worker";
import { toApplicationContext } from "@/workers/utils/task-context.mapper";
import { toTaskSchedulingOptions } from "@/workers/utils/task-scheduling.mapper";
import { workerService } from "@/workers/worker.service";
import { createWorkerDefinition, type WorkerEnqueueOptions } from "@/workers/worker.types";

import { createScanDeadline, finishTimedOutScan, isScanTimeout } from "./library-scan-deadline.utils";
import { enqueueIngestWork, enqueueRefreshWork, resolveScanWorkload } from "./library-scan-enqueue.utils";
import type {
	LibraryScanData,
	LibraryScanOrchestration,
	LibraryScanResults,
	LibraryScanSchedule,
	LibraryScanTaskDependencies,
	ScanEnqueueState,
} from "./library-scan.types";

export type {
	LibraryScanData,
	LibraryScanOrchestration,
	LibraryScanResults,
	LibraryScanSchedule,
	LibraryScanTaskDependencies,
} from "./library-scan.types";

const defaultDependencies: LibraryScanTaskDependencies = {
	findLibrary: (libraryId) => librariesRepository.findWithPaths(libraryId),
	scanPaths: (libraryId, type, paths, signal, changedPaths) =>
		changedPaths && changedPaths.length > 0
			? scannerService.scanChangedPaths(libraryId, type, paths, changedPaths, signal)
			: scannerService.scanPaths(libraryId, type, paths, signal),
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
	notifyScanStarted: (input) => realtimeService.broadcast("library:scan:started", input),
	notifyScanProgress: (input) => realtimeService.broadcast("library:scan:progress", input),
	notifyScanCompleted: (input) => realtimeService.broadcast("library:scan:completed", input),
	notifyLibraryChanges: (input) => libraryChangeNotificationService.notifyChanges(input),
	loadCheckpoint: (libraryId) => scanStateRepository.get(libraryId),
	saveCheckpoint: (libraryId, checkpoint) => scanStateRepository.set(libraryId, checkpoint),
	deleteCheckpoint: (libraryId) => scanStateRepository.delete(libraryId),
	pruneScanFindings: (libraryId, scannedFilePaths, scannedRoots) =>
		scanFindingsRepository.pruneStale(libraryId, scannedFilePaths, scannedRoots),
	filterBlockedPaths: (libraryId, filePaths) => scanBlockedPathsRepository.filterUnblocked(libraryId, filePaths),
	updateScanProgress: (operationId, progress) => workerOperationRepository.writeScanProgress(operationId, progress),
	countFailedFiles: (libraryId) => scanFindingsRepository.countActiveScanFindings(libraryId),
	now: () => Date.now(),
};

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

/** The counters reported when every discovered file was handed to the queues. */
function buildScanResult(input: {
	libraryId: string;
	state: ScanEnqueueState;
	progress: ScanProgress;
	scanMode: ScanMode;
}): LibraryScanResults {
	const { libraryId, state, progress, scanMode } = input;
	const isFull = scanMode === "full";
	const changed = state.newFilePaths.length + state.changedMediaFileIds.length;

	const result: LibraryScanResults = {
		libraryId,
		scannedFiles: state.scannedFiles,
		createdFiles: state.newFilePaths.length,
		existingFiles: state.scannedFiles - state.newFilePaths.length,
		removedFiles: state.removedFilePaths.length,
		failedFiles: progress.failedFiles,
		analyzedFiles: progress.analyzedFiles,
		summary: {
			total: state.scannedFiles,
			analyzed: isFull ? state.scannedFiles : changed,
			changed,
			skipped: isFull ? 0 : state.unchangedFilePaths.length,
		},
	};
	if (state.incompleteRoots.length > 0) result.incompleteRoots = state.incompleteRoots;

	return result;
}

/** A watcher scan diffs only its changed subset; pruning would purge findings for untouched files. */
function changedScanDependencies(dependencies: LibraryScanTaskDependencies, changedPaths: readonly string[]): LibraryScanTaskDependencies {
	return {
		...dependencies,
		scanPaths: (libraryId, type, paths, signal) => dependencies.scanPaths(libraryId, type, paths, signal, changedPaths),
		pruneScanFindings: undefined,
	};
}

/** Logs a partial scan once, so the terminal "completed" phase never reads as a full listing. */
function warnIncompleteScanRoots(context: ApplicationContext, libraryId: string, incompleteRoots: readonly string[]): void {
	if (incompleteRoots.length === 0) return;

	context.logger?.warn("Library scan completed with incomplete roots — the listing was partial", { libraryId, incompleteRoots });
}

/** What a full scan re-probes versus what an incremental scan refreshes. */
function scanTargetsFor(state: ScanEnqueueState, mode: ScanMode): { ingest: string[]; refresh: string[] } {
	if (mode === "full") return { ingest: state.ingestFilePaths, refresh: [] };

	return { ingest: state.newFilePaths, refresh: state.changedMediaFileIds };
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
	const now = (): number => dependencies.now?.() ?? Date.now();
	const startedAt = now();
	let state: ScanEnqueueState | undefined;
	let deadline: ReturnType<typeof createScanDeadline> | undefined;
	let scanTimeoutMinutes: number | null = null;
	try {
		context.signal?.throwIfAborted();
		dependencies.publishScanStarted({ libraryId: data.libraryId, scanId: operationId, correlationId: operationId });

		const library = await dependencies.findLibrary(data.libraryId);
		assertFound(library, "Library", data.libraryId);
		dependencies.notifyScanStarted({ libraryId: data.libraryId, libraryTitle: library.name });

		scanTimeoutMinutes = library.scanTimeoutMinutes;
		// Null or zero keeps the server's stall guard as the only bound: a big but
		// progressing library is never cut short by an implicit default.
		deadline = createScanDeadline({ scanTimeoutMinutes, context, now, startedAt });
		const { checkDeadline, scanContext } = deadline;
		checkDeadline();

		const pathsToScan = data.paths && data.paths.length > 0 ? data.paths : library.paths.map((p) => p.path);
		const pathsSignature = pathsToScan.join("\n");
		const libraryType: LibraryType = library.type === "local_videos" ? "local_video" : mapLibraryType(library.type);

		const changedPaths = data.changedPaths !== undefined && data.changedPaths.length > 0 ? data.changedPaths : undefined;
		let scanDependencies = dependencies;
		if (changedPaths !== undefined) scanDependencies = changedScanDependencies(dependencies, changedPaths);

		state = await resolveScanWorkload(
			data,
			{ operationId, libraryType, pathsToScan, pathsSignature, checkDeadline },
			scanContext,
			scanDependencies,
			progress,
		);
		// Watcher-triggered work is always incremental: a configured "full" mode
		// must not re-probe every unchanged file in the library.
		const mode = changedPaths === undefined ? dependencies.getScanMode() : "incremental";
		// A full scan re-probes every discovered file; an incremental scan relies on
		// the size/mtime diff and re-probes only new and changed files.
		const targets = scanTargetsFor(state, mode);
		state.progressTotal = targets.ingest.length + targets.refresh.length;
		const enqueueOptions = { taskScheduling, context: scanContext, dependencies, checkDeadline };
		// awaits: sequential — the enqueue steps run in order; the digest is reported only after the checkpoint is cleared
		await enqueueIngestWork(state, data, libraryType, enqueueOptions, targets.ingest);
		await enqueueRefreshWork(state, data, { ...enqueueOptions, targets: targets.refresh });

		// Everything enqueued — the checkpoint has served its purpose.
		await dependencies.deleteCheckpoint(data.libraryId);
		warnIncompleteScanRoots(context, data.libraryId, state.incompleteRoots);
		// awaits: sequential — the terminal phase is persisted before change notifications go out
		await dependencies.updateScanProgress(operationId, { ...progress, phase: "completed" });
		await dependencies.notifyLibraryChanges?.({
			libraryId: data.libraryId,
			libraryTitle: library.name,
			newFilePaths: state.newFilePaths,
			changedMediaFileIds: state.changedMediaFileIds,
		});
		dependencies.emitScanCompleted({
			libraryId: data.libraryId,
			scanId: operationId,
			errors: state.incompleteRoots.length,
			correlationId: operationId,
		});
		dependencies.notifyScanCompleted({ libraryId: data.libraryId, libraryTitle: library.name });
		detachCatching(dependencies.enqueueSubtitlePreExtraction());
		const result = buildScanResult({ libraryId: data.libraryId, state, progress, scanMode: mode });
		context.logger?.info("Library scan tasks queued", {
			...result,
			scanMode: mode,
			queuedIngestTasks: targets.ingest.length,
			queuedRefreshTasks: targets.refresh.length,
		});

		return result;
	} catch (error) {
		const elapsedMs = now() - startedAt;
		if (deadline && isScanTimeout({ error, deadlineMs: deadline.deadlineMs, elapsedMs, callerAborted: context.signal?.aborted === true })) {
			return await finishTimedOutScan({
				dependencies,
				context,
				progress,
				state,
				operationId,
				libraryId: data.libraryId,
				scanTimeoutMinutes,
				elapsedMs,
			});
		}

		// Emit even when aborted — downstream consumers must learn the scan ended
		// incomplete. The checkpoint persisted before the abort lets the next
		// scan of this library detect the interruption and recompute its
		// workload from disk.
		try {
			const phase = context.signal?.aborted ? "cancelled" : "failed";
			await dependencies.updateScanProgress(operationId, { ...progress, phase });
			dependencies.emitScanCompleted({ libraryId: data.libraryId, scanId: operationId, errors: 1, correlationId: operationId });
			dependencies.notifyScanCompleted({ libraryId: data.libraryId });
		} catch (completionError) {
			context.logger?.error("Failed to publish failed library scan event", completionError, { libraryId: data.libraryId });
		}

		throw toDomainError(error, `Library scan failed: ${data.libraryId}`, "scan.failed");
	}
}

// ─── Enqueue Function ─────────────────────────────────────────────────────────

export async function enqueueLibraryScan(
	data: LibraryScanData,
	options: WorkerEnqueueOptions = {},
	/** Override for catch-up scans that must not collide with the primary scan's key. */
	dedupeKey?: string,
	intakeOptions?: EnqueueManyOptions,
): Promise<LibraryScanSchedule> {
	const task = await workerService.addItem(
		libraryScanWorker.id,
		data,
		{
			...options,
			priority: options.priority ?? LIBRARY_SCAN_PRIORITY,
			dedupeKey: dedupeKey ?? buildLibraryScanDedupeKey(data.libraryId, data.pathId),
			reference: { type: "library", id: data.libraryId },
		},
		intakeOptions,
	);

	return { operationId: task.operationId ?? undefined, taskId: task.id };
}
