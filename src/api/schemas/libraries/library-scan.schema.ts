import { LibraryScanProgressSchema, ScanPhaseSchema, WorkerOperationSchema } from "@reelvault/sdk/common";
import { t } from "elysia";

/**
 * Additive to the SDK scan-progress contract: the persisted phase and counters.
 * The original `status` and `progressPercent` fields stay unchanged.
 */
export const ScanCountersSchema = t.Object({
	totalFiles: t.Integer({ minimum: 0 }),
	analyzedFiles: t.Integer({ minimum: 0 }),
	changedFiles: t.Integer({ minimum: 0 }),
	skippedFiles: t.Integer({ minimum: 0 }),
	failedFiles: t.Integer({ minimum: 0 }),
});

export const LibraryScanProgressWithCountersSchema = t.Object({
	...LibraryScanProgressSchema.properties,
	phase: ScanPhaseSchema,
	...ScanCountersSchema.properties,
});

/** Same addition on the admin worker-operation DTO, where terminal phases are visible. */
export const AdminWorkerOperationSchema = t.Object({
	...WorkerOperationSchema.properties,
	scanPhase: t.Optional(t.Union([ScanPhaseSchema, t.Null()])),
	...ScanCountersSchema.properties,
});
