import type { WorkerBackoffType } from "@reelvault/sdk/common";
import type { schema } from "@/integrations/drizzle-orm/database.schema";

export type WorkerItem = typeof schema.workerJobs.$inferSelect;
export type WorkerItemStatus = WorkerItem["status"];
export type WorkerItemSummary = Omit<WorkerItem, "data">;
export type ActiveWorkerItem = Pick<WorkerItem, "id" | "operationId">;

/** Safe, translatable description of a terminal worker failure, stored as JSON on a failed job. */
export interface WorkerFailureDetails {
	/** Stable machine code (a DomainError code when one was thrown). */
	code: string;
	/** Interpolation values for the code's translation, scrubbed of paths and secrets. */
	params: Record<string, string | number | boolean | null>;
	jobType: string;
	jobId: string;
	attempts: number;
	/** Stable translation key an admin UI can resolve instead of showing a raw stack or message. */
	labelKey: string;
}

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
