import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import type { TerminalRowsPurgeOptions } from "@/repositories/workers/worker-jobs.types";
import type { CreateWorkerOperationInput } from "@/repositories/workers/worker-operation.types";

import { createOperation, ensureOperation, markResumed, removeOperation, requestCancel } from "./lifecycle.writer";
import {
	incrementTotalItems,
	markJobFinished,
	markJobRetried,
	markJobStarted,
	markPendingJobsCancelled,
	reconcileFromJobs,
	updateProgress,
} from "./progress.writer";
import {
	findActiveLibraryScans,
	findActiveOperationByReference,
	findLatestLibraryScanTimes,
	findOperationById,
	findScanProgress,
	getOperationItemsSummary,
	listOperationItems,
	listOperations,
	type OperationItemsOptions,
	type OperationListOptions,
} from "./reads.reader";
import { cleanupExpiredOperations, countTerminalOperations, finalizeTerminalOperations, purgeTerminalOperations } from "./retention.writer";
import type { ScanProgress } from "./scan-progress.types";
import { writeScanProgress } from "./scan-progress.writer";
import { completeStreamSlot, markStreamAttached, releaseStreamSlot } from "./streams.writer";

export type { ActiveLibraryScan } from "./reads.reader";

export const workerOperationRepository = {
	create(input: CreateWorkerOperationInput) {
		return createOperation(input);
	},

	/** Inserts the operation inside the caller's transaction unless its row already exists. */
	ensure(input: CreateWorkerOperationInput, tx?: DatabaseTransaction) {
		return ensureOperation(input, tx);
	},

	findById(id: string) {
		return findOperationById(id);
	},

	/** Newest non-terminal operation of a type attached to a reference — used to join an in-flight batch. */
	findActiveByReference(type: string, referenceType: string, referenceId: string) {
		return findActiveOperationByReference(type, referenceType, referenceId);
	},

	/** Latest library-scan operation time per library; see {@link findLatestLibraryScanTimes}. */
	findLatestLibraryScanTimes(libraryIds: readonly string[]) {
		return findLatestLibraryScanTimes(libraryIds);
	},

	findActiveLibraryScans() {
		return findActiveLibraryScans();
	},

	findScanProgress(operationId: string) {
		return findScanProgress(operationId);
	},

	/** Replaces the scan phase and counters in one statement. */
	writeScanProgress(operationId: string, progress: ScanProgress, tx?: DatabaseTransaction) {
		return writeScanProgress(operationId, progress, tx);
	},

	list(options: OperationListOptions = {}) {
		return listOperations(options);
	},

	listItems(operationId: string, options: OperationItemsOptions = {}) {
		return listOperationItems(operationId, options);
	},

	getOperationItemsSummary(operationId: string) {
		return getOperationItemsSummary(operationId);
	},

	incrementTotalItems(operationId: string, amount: number, tx?: DatabaseTransaction) {
		return incrementTotalItems(operationId, amount, tx);
	},

	updateProgress(operationId: string, progressPercent: number, tx?: DatabaseTransaction) {
		return updateProgress(operationId, progressPercent, tx);
	},

	markJobStarted(operationId: string, now: Date = new Date(), tx?: DatabaseTransaction, amount = 1) {
		return markJobStarted(operationId, now, tx, amount);
	},

	/** Keeps a streaming-session operation alive while its ffmpeg process runs; see {@link markStreamAttached}. */
	markStreamAttached(operationId: string) {
		return markStreamAttached(operationId);
	},

	/** Releases the streaming slot counter — the reaper calls this on session teardown. */
	releaseStreamSlot(operationId: string) {
		return releaseStreamSlot(operationId);
	},

	/** Closes the slot after a natural ffmpeg EOF; see {@link completeStreamSlot}. */
	completeStreamSlot(operationId: string) {
		return completeStreamSlot(operationId);
	},

	markJobRetried(operationId: string, now: Date = new Date(), tx?: DatabaseTransaction, amount = 1) {
		return markJobRetried(operationId, now, tx, amount);
	},

	markJobFinished(
		operationId: string,
		jobStatus: "completed" | "failed" | "cancelled",
		now: Date = new Date(),
		tx?: DatabaseTransaction,
		amount = 1,
	) {
		return markJobFinished(operationId, jobStatus, now, tx, amount);
	},

	/** Cancels pending (not running) jobs; see {@link markPendingJobsCancelled}. */
	markPendingJobsCancelled(operationId: string, now: Date = new Date(), tx?: DatabaseTransaction, amount = 1) {
		return markPendingJobsCancelled(operationId, now, tx, amount);
	},

	/** Admin resume: clear the cancel request and re-arm the operation for its re-enqueued jobs. */
	markResumed(id: string, totalItems = 0) {
		return markResumed(id, totalItems);
	},

	reconcileFromJobs(operationId: string) {
		return reconcileFromJobs(operationId);
	},

	requestCancel(id: string) {
		return requestCancel(id);
	},

	remove(id: string) {
		return removeOperation(id);
	},

	finalizeTerminalOperations(now: Date = new Date(), retentionDays = 7) {
		return finalizeTerminalOperations(now, retentionDays);
	},

	cleanupExpired(now: Date = new Date(), retentionDays = 7) {
		return cleanupExpiredOperations(now, retentionDays);
	},

	purgeTerminalOperations(options: TerminalRowsPurgeOptions = {}) {
		return purgeTerminalOperations(options);
	},

	/** What `purgeTerminalOperations` would delete with the same filters. */
	countTerminalOperations(options: TerminalRowsPurgeOptions = {}) {
		return countTerminalOperations(options);
	},
};
