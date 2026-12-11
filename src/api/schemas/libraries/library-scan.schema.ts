import { LibraryScanProgressSchema, WorkerOperationSchema } from "@reelvault/sdk/common";
import { t } from "elysia";

/**
 * Additive to the SDK scan-progress contract: the persisted phase and counters.
 * The original `status` and `progressPercent` fields stay unchanged.
 */
export const ScanPhaseSchema = t.Union([
	t.Literal("queued"),
	t.Literal("discovering"),
	t.Literal("enqueueing"),
	t.Literal("completed"),
	t.Literal("failed"),
	t.Literal("cancelled"),
	t.Literal("timed_out"),
]);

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

export const LibraryScanProgressWithCountersResponseSchema = t.Object({
	data: t.Array(LibraryScanProgressWithCountersSchema),
});

/** Same addition on the admin worker-operation DTO, where terminal phases are visible. */
export const AdminWorkerOperationSchema = t.Object({
	...WorkerOperationSchema.properties,
	scanPhase: t.Optional(t.Union([ScanPhaseSchema, t.Null()])),
	...ScanCountersSchema.properties,
});
