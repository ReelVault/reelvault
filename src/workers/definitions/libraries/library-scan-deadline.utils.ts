import { MINUTE } from "@/config/server/server.constants";
import type { ScanProgress } from "@/repositories/workers/worker-operation/scan-progress.types";
import { timeoutSignal } from "@/utils/async/cancellation.utils";
import type { ApplicationContext } from "@/utils/safe-execute/task-context.types";

import { type CheckDeadline, type LibraryScanResults, ScanDeadlineExceededError, type ScanEnqueueState } from "./library-scan.types";

/** A nullable/zero timeout means no per-library cap: the worker's stall guard stays in charge. */
export function createScanDeadline(options: {
	scanTimeoutMinutes: number | null;
	context: ApplicationContext;
	now: () => number;
	startedAt: number;
}): { checkDeadline: CheckDeadline; scanContext: ApplicationContext; deadlineMs: number | undefined } {
	const { scanTimeoutMinutes, context, now, startedAt } = options;
	const deadlineMs = scanTimeoutMinutes !== null && scanTimeoutMinutes > 0 ? scanTimeoutMinutes * MINUTE : undefined;
	const checkDeadline: CheckDeadline = () => {
		if (deadlineMs !== undefined && now() - startedAt >= deadlineMs) throw new ScanDeadlineExceededError();
	};
	// Discovery and enqueueing share the deadline with the caller's cancellation.
	const scanContext: ApplicationContext =
		deadlineMs === undefined ? context : { ...context, signal: timeoutSignal(deadlineMs, context.signal) };

	return { checkDeadline, scanContext, deadlineMs };
}

/** An explicit user cancellation wins over a deadline that fired at the same time. */
export function isScanTimeout(options: {
	error: unknown;
	deadlineMs: number | undefined;
	elapsedMs: number;
	callerAborted: boolean;
}): boolean {
	if (options.error instanceof ScanDeadlineExceededError) return true;

	return options.deadlineMs !== undefined && !options.callerAborted && options.elapsedMs >= options.deadlineMs;
}

interface ScanDeadlineReporter {
	updateScanProgress(operationId: string, progress: ScanProgress): Promise<void>;
	emitScanCompleted(input: { libraryId: string; scanId: string; errors: number; correlationId: string }): void;
	notifyScanCompleted(input: { libraryId: string; libraryTitle?: string }): void;
}

/**
 * Ends a timed-out scan as a completed task with a terminal `timed_out` phase.
 * Work already handed to the queues is intentionally left alone: ingest dedupe
 * covers it, and the checkpoint we keep lets the next scan detect the
 * interruption (it recomputes the workload from disk). Only this scan task
 * ends here.
 */
export async function finishTimedOutScan(options: {
	dependencies: ScanDeadlineReporter;
	context: ApplicationContext;
	progress: ScanProgress;
	state: ScanEnqueueState | undefined;
	operationId: string;
	libraryId: string;
	scanTimeoutMinutes: number | null;
	elapsedMs: number;
}): Promise<LibraryScanResults> {
	const { dependencies, context, progress, state, operationId, libraryId, scanTimeoutMinutes, elapsedMs } = options;
	Object.assign(progress, { phase: "timed_out" });
	try {
		await dependencies.updateScanProgress(operationId, { ...progress, phase: "timed_out" });
		dependencies.emitScanCompleted({ libraryId, scanId: operationId, errors: 1, correlationId: operationId });
		dependencies.notifyScanCompleted({ libraryId });
	} catch (completionError) {
		context.logger?.error("Failed to publish timed-out library scan event", completionError, { libraryId });
	}
	const queuedIngest = state?.ingestCursor ?? 0;
	context.logger?.warn("Library scan reached its per-library deadline", {
		libraryId,
		scanId: operationId,
		scanTimeoutMinutes,
		elapsedMs,
		...progress,
	});

	return {
		libraryId,
		scannedFiles: progress.totalFiles,
		createdFiles: queuedIngest,
		existingFiles: Math.max(0, progress.totalFiles - queuedIngest),
		removedFiles: state?.removedFilePaths.length ?? 0,
		failedFiles: progress.failedFiles,
		analyzedFiles: progress.analyzedFiles,
		summary: {
			total: progress.totalFiles,
			analyzed: progress.analyzedFiles,
			changed: progress.changedFiles,
			skipped: progress.skippedFiles,
		},
		timedOut: true,
		elapsedMs,
	};
}
