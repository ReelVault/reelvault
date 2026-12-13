import type { ScanMode } from "@/config/definitions/scanning.definitions";
import type { LibraryType } from "@/modules/scanner/scanner.types";
import type { ScanCheckpoint } from "@/repositories/libraries/scan-state.repository";
import type { ScanProgress } from "@/repositories/workers/worker-operation/scan-progress.types";
import type { LibraryChangeInput } from "@/services/notifications/core/library-change-notification.service";
import type { LocalLibraryWithRelations } from "@/utils/media/library.types";
import type { TaskSchedulingOptions } from "@/utils/safe-execute/task-context.types";
import type { MediaFileIngestData } from "@/workers/definitions/media/media-file-ingest/media-file-ingest.types";

export interface LibraryScanData {
	libraryId: string;
	paths?: string[] | undefined;
	pathId?: string | undefined;
	/** Concrete files reported by the watcher; omitted for full/manual/scheduled scans. */
	changedPaths?: string[] | undefined;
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
	/** Only set when the per-library deadline stopped the scan before its queues were drained. */
	timedOut?: boolean | undefined;
	/** Roots whose listing was incomplete (timeout/walk/stat failure); only set when the scan was partial. */
	incompleteRoots?: string[] | undefined;
	elapsedMs?: number | undefined;
}

export interface LibraryScanSchedule {
	operationId?: string | undefined;
	taskId: string;
}

export interface LibraryScanOrchestration {
	operationId?: string | undefined;
	taskId?: string | undefined;
}

/** Raised by the scan's own deadline checks, never by the worker pool's cancellation signal. */
export class ScanDeadlineExceededError extends Error {
	constructor() {
		super("Library scan deadline reached");
		this.name = "ScanDeadlineExceededError";
	}
}

export type CheckDeadline = () => void;

/** Mutable scan progress — cursors advance as batches are enqueued and persisted. */
export interface ScanEnqueueState {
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
	/** Roots the discovery could not fully list; findings under them survive pruning. */
	incompleteRoots: string[];
	ingestCursor: number;
	refreshCursor: number;
	/** Shared with the task so a terminal phase carries the last persisted counters. */
	progress: ScanProgress;
	/** Actual enqueue workload of this mode — the denominator for enqueue progress. */
	progressTotal: number;
	/** Last whole percent broadcast for this scan; an unchanged percent is not re-sent. */
	lastNotifiedProgressPercent?: number | undefined;
}

export interface LibraryScanTaskDependencies {
	findLibrary(libraryId: string): Promise<LocalLibraryWithRelations | undefined>;
	scanPaths(
		libraryId: string,
		type: LibraryType,
		paths: string[],
		signal?: AbortSignal,
		changedPaths?: readonly string[],
	): Promise<{
		filePaths: string[];
		newFilePaths: string[];
		changedMediaFileIds: string[];
		unchangedFilePaths: string[];
		removedFilePaths: string[];
		incompleteRoots: string[];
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
	/** Pushes `library:scan:started` to connected realtime clients when a scan begins. */
	notifyScanStarted(input: { libraryId: string; libraryTitle?: string }): void;
	/** Pushes `library:scan:progress` (whole percent) after the scan progress write for the chunk. */
	notifyScanProgress(input: { libraryId: string; percent: number }): void;
	/** Pushes `library:scan:completed` to connected realtime clients (web/mobile UIs invalidate their catalog caches). */
	notifyScanCompleted(input: { libraryId: string; libraryTitle?: string }): void;
	/** Reports the whole disk diff to the notification gate as one bulk event. */
	notifyLibraryChanges?(input: LibraryChangeInput): Promise<void>;
	/**
	 * Interrupted-scan checkpoint: written once before the enqueue phase and
	 * read on the next scan only to detect the interruption (and surface the
	 * pending counts) — the workload is always recomputed from disk, never
	 * resumed from the stale list, so enqueue cursors are not persisted per
	 * chunk.
	 */
	loadCheckpoint(libraryId: string): Promise<ScanCheckpoint | undefined>;
	saveCheckpoint(libraryId: string, checkpoint: ScanCheckpoint): Promise<void>;
	deleteCheckpoint(libraryId: string): Promise<void>;
	/** Drops findings for files inside the scanned roots that this scan no longer sees. */
	pruneScanFindings?:
		| ((libraryId: string, scannedFilePaths: readonly string[], scannedRoots: readonly string[]) => Promise<void>)
		| undefined;
	/** Removes curator-blocked paths from the files a scan would ingest. */
	filterBlockedPaths?(libraryId: string, filePaths: readonly string[]): Promise<string[]>;
	/** Persists the phase and counters on the scan's worker operation. */
	updateScanProgress(operationId: string, progress: ScanProgress): Promise<void>;
	/** Files currently recorded as un-ingestable for this library — the scan's failed count. */
	countFailedFiles(libraryId: string): Promise<number>;
	/** Injectable clock so a slow scan's deadline can be tested without sleeping. */
	now?(): number;
}
