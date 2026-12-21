import type { WorkerBackoffType, WorkerFailureDetails as SDKWorkerFailureDetails } from "@reelvault/sdk/common";

import type { schema } from "@/integrations/drizzle-orm/database.schema";

export type WorkerItem = typeof schema.workerJobs.$inferSelect;
export type WorkerItemStatus = WorkerItem["status"];
export type WorkerItemSummary = Omit<WorkerItem, "data">;
export type ActiveWorkerItem = Pick<WorkerItem, "id" | "operationId">;

/** A job cancelled while a claim pass filtered it out; carries what the metadata-refresh purge needs. */
export type CancelledClaimJob = Pick<WorkerItem, "id" | "operationId" | "workerId" | "dedupeKey" | "referenceId" | "data">;

/** Safe, translatable description of a terminal worker failure, stored as JSON on a failed job. */
export type WorkerFailureDetails = SDKWorkerFailureDetails;

export interface WorkerItemStats {
	workerId: string;
	status: WorkerItemStatus;
	count: number;
}

export interface EnqueueWorkerItemInput {
	id: string;
	workerId: string;
	operationId?: string | undefined;
	dependsOnJobId?: string | undefined;
	dependsOnTaskIds?: string[] | undefined;
	data: string;
	dedupeKey?: string | undefined;
	referenceType?: string | undefined;
	referenceId?: string | undefined;
	priority: number;
	maxAttempts: number;
	backoffType: WorkerBackoffType;
	backoffDelayMs: number;
	runAt: Date;
}

export interface ClaimNextInput {
	workerId: string;
	runnerId: string;
	concurrency: number;
	timeoutMs: number;
	now: Date;
	excludeActiveIds?: string[] | undefined;
}

/** The terminal states a purge can remove. */
export type TerminalJobStatus = "completed" | "failed" | "cancelled" | "all_terminal";

/** Which terminal rows a purge touches, and the age cutoff. */
export interface TerminalRowsPurgeOptions {
	status?: TerminalJobStatus | undefined;
	cutoffDate?: Date | undefined;
}
