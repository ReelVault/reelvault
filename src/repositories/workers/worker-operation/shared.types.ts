import type { schema } from "@/integrations/drizzle-orm/database.schema";

export type WorkerOperationRecord = typeof schema.workerOperations.$inferSelect;
export type WorkerOperationStatus = WorkerOperationRecord["status"];

/** An operation with its estimated time to completion. */
export interface WorkerOperation extends WorkerOperationRecord {
	etaMs: number | null;
}

export interface CreateWorkerOperationInput {
	id: string;
	type: string;
	referenceType?: string | undefined;
	referenceId?: string | undefined;
	error?: string | undefined;
}
