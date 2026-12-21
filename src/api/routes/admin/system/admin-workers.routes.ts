import {
	AdminWorkerJobsQuerySchema,
	PageResponseSchema,
	PurgeWorkerHistoryOptionsSchema,
	PurgeWorkerHistoryResponseSchema,
	ResumeWorkerOperationResponseSchema,
	SuccessResponseSchema,
	UpdateWorkerBodySchema,
	UpdateWorkerResultSchema,
	WorkerCategoryRunResponseSchema,
	WorkerCategorySchema,
	WorkerJobSchema,
	WorkerJobStateSchema,
	WorkerOperationJobsResponseSchema,
	WorkerRetryResponseSchema,
	WorkerStatusFilterSchema,
	WorkerSummarySchema,
	WorkerWatchdogStateSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";

import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { adminShell } from "@/api/routes/admin/admin-shell.routes";
import { PaginationSchema, projectedResponseSchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { JobIdParams, OperationIdParams, WorkerIdParams } from "@/api/schemas/common/route-params.schema";
import { AdminWorkerOperationSchema } from "@/api/schemas/libraries/library-scan.schema";
import { adminWorkerOperationsService } from "@/services/admin/admin-worker-operations/admin-worker-operations.service";

/**
 * Additive to the SDK contract: failed jobs gain a `failure` object. The details
 * are narrowed from the stored JSON in the admin service before they reach here.
 */
const AdminWorkerJobSchema = t.Object({
	...WorkerJobSchema.properties,
	failure: t.Optional(t.Unknown()),
});

/** Shared body for the single-worker cancel endpoint. */
function toCancelPendingResponse(count: number) {
	return { success: true as const, cancelledCount: count };
}

/** Both cancel-all endpoints accept the same opt-in dry run. */
const CancelAllBodySchema = t.Optional(t.Object({ dryRun: t.Optional(t.Boolean()) }));
const CancelAllResponseSchema = t.Object({
	success: t.Literal(true),
	dryRun: t.Boolean(),
	cancelledCount: t.Integer({ minimum: 0 }),
	byWorker: t.Optional(t.Array(t.Object({ workerId: t.String(), count: t.Integer({ minimum: 0 }) }))),
});

export const adminWorkersRoutes = adminShell()
	.model({
		"admin.workerSummaries": t.Array(WorkerSummarySchema),
		"admin.workerSummary": WorkerSummarySchema,
		"admin.workerJobs": PageResponseSchema(projectedResponseSchema(AdminWorkerJobSchema)),
		"admin.workerJob": AdminWorkerJobSchema,
		"admin.workerOperation": AdminWorkerOperationSchema,
		"admin.workerOperations": PageResponseSchema(AdminWorkerOperationSchema),
		"admin.workerOperationJobsResponse": WorkerOperationJobsResponseSchema,
		"admin.workerRunResponse": t.Object({
			success: t.Literal(true),
			jobId: t.String(),
			operationId: t.Optional(t.String()),
		}),
		"admin.workerCategoryRunResponse": WorkerCategoryRunResponseSchema,
		"admin.cancelPendingResponse": t.Object({
			success: t.Literal(true),
			cancelledCount: t.Integer({ minimum: 0 }),
		}),
		"admin.purgeHistoryResponse": PurgeWorkerHistoryResponseSchema,
	})

	.get("/workers", async () => await adminWorkerOperationsService.getWorkerSummaries(), {
		rateLimit: routeLimit("admin-workers-list", 120),
		response: { ...ROUTE_ERRORS.ADMIN, 200: "admin.workerSummaries" },
		detail: {
			operationId: "listAdminWorkers",
			summary: "List registered workers with queue statistics, schedules/triggers, and last execution state",
			description: "List registered workers with queue statistics, schedules/triggers, and last execution state.",
		},
	})
	.get("/workers/:workerId", async ({ params }) => await adminWorkerOperationsService.getWorkerSummary(params.workerId), {
		rateLimit: routeLimit("admin-workers-get", 120),
		params: WorkerIdParams,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: "admin.workerSummary" },
		detail: {
			operationId: "getAdminWorker",
			summary: "Read one registered worker's queue statistics, schedule and last execution state",
			description: "Read one registered worker's queue statistics, schedule and last execution state.",
		},
	})
	.get("/workers/watchdog", () => adminWorkerOperationsService.getWatchdogState(), {
		rateLimit: routeLimit("admin-workers-watchdog", 120),
		response: { ...ROUTE_ERRORS.ADMIN, 200: WorkerWatchdogStateSchema },
		detail: {
			operationId: "getAdminWorkersWatchdog",
			summary: "Read worker watchdog recoveries",
			description: "Polling stalls and orphaned-job recoveries of the worker watchdog, counted since this server process started.",
		},
	})
	.post(
		"/workers/:workerId/run",
		async ({ params, body, actor }) => {
			return await adminWorkerOperationsService.runWorker(params.workerId, body, actor);
		},
		{
			rateLimit: routeLimit("admin-workers-run", 20),
			params: WorkerIdParams,
			// Arbitrary worker payload — each worker validates its own `data` shape.
			body: t.Optional(t.Unknown()),
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_CONFLICT, 200: "admin.workerRunResponse" },
			detail: {
				operationId: "runAdminWorker",
				summary: "Manually trigger immediate execution of a worker task",
				description: "Manually trigger immediate execution of a worker task.",
			},
		},
	)
	.post(
		"/workers/bulk-run",
		async ({ body, actor }) => {
			return await adminWorkerOperationsService.runWorkerCategory(body.category, actor);
		},
		{
			rateLimit: routeLimit("admin-workers-category-run", 20),
			body: t.Object({ category: WorkerCategorySchema }),
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: "admin.workerCategoryRunResponse" },
			detail: {
				operationId: "bulkRunWorkers",
				summary: "Run every worker of a category",
				description: "Run every registered worker of a category; workers already queued or running are skipped.",
			},
		},
	)
	.post(
		"/workers/:workerId/cancel",
		async ({ params, actor }) => {
			const { count } = await adminWorkerOperationsService.cancelPendingItems(params.workerId, actor);

			return toCancelPendingResponse(count);
		},
		{
			rateLimit: routeLimit("admin-workers-cancel", 20),
			params: WorkerIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: "admin.cancelPendingResponse" },
			detail: {
				operationId: "cancelAdminWorker",
				summary: "Cancel active and pending tasks in a specific worker queue",
				description: "Cancel active and pending tasks in a specific worker queue.",
			},
		},
	)
	.patch(
		"/workers/:workerId",
		async ({ params, body, actor }) => await adminWorkerOperationsService.updateWorker(params.workerId, body, actor),
		{
			rateLimit: routeLimit("admin-workers-update", 20),
			params: WorkerIdParams,
			body: UpdateWorkerBodySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: UpdateWorkerResultSchema },
			detail: {
				operationId: "updateWorker",
				summary: "Update a worker's schedule",
				description:
					"Pause (`enabled: false`) or resume a worker's scheduled runs and replace its triggers (startup, daily, weekly, interval). Manual runs are not affected. The reply carries the resulting schedule state and, when changed, the triggers.",
			},
		},
	)
	.post(
		"/workers/bulk-cancel",
		async ({ body, actor }) => {
			if (body?.dryRun === true) {
				const { count, byWorker } = await adminWorkerOperationsService.previewCancelPendingItems();

				return { success: true as const, dryRun: true, cancelledCount: count, byWorker };
			}

			const { count } = await adminWorkerOperationsService.cancelPendingItems(undefined, actor);

			return { success: true as const, dryRun: false, cancelledCount: count };
		},
		{
			rateLimit: routeLimit("admin-workers-cancel-all", 10),
			body: CancelAllBodySchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 200: CancelAllResponseSchema },
			detail: {
				operationId: "bulkCancelAdminWorkers",
				summary: "Cancel all pending items across all worker queues",
				description:
					"Cancel all pending items across all worker queues. With dryRun: true nothing is cancelled and the response counts pending jobs per worker.",
			},
		},
	)
	.post(
		"/jobs/bulk-delete",
		async ({ body, actor }) => {
			return await adminWorkerOperationsService.purgeHistory(body ?? {}, actor);
		},
		{
			rateLimit: routeLimit("admin-jobs-bulk-delete", 10),
			body: t.Optional(PurgeWorkerHistoryOptionsSchema),
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 200: "admin.purgeHistoryResponse" },
			detail: {
				operationId: "bulkDeleteJobHistory",
				summary: "Delete finished job and operation history",
				description:
					"Purge completed, failed, or cancelled historical worker jobs and operations. With `dryRun: true` nothing is deleted and the response counts what a purge would remove.",
			},
		},
	)

	.get("/jobs", async ({ query }) => await adminWorkerOperationsService.getItems(query), {
		rateLimit: routeLimit("admin-workers-jobs-list", 120),
		query: AdminWorkerJobsQuerySchema,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 200: "admin.workerJobs" },
		detail: {
			operationId: "listAdminJobs",
			summary: "List queued, running, and finished worker jobs, one page at a time, filtered by worker and status",
			description: "List queued, running, and finished worker jobs, one page at a time, filtered by worker and status.",
		},
	})
	.get("/jobs/:jobId", async ({ params }) => await adminWorkerOperationsService.getItem(params.jobId), {
		rateLimit: routeLimit("admin-workers-jobs-get", 120),
		params: JobIdParams,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: "admin.workerJob" },
		detail: {
			operationId: "getAdminJob",
			summary: "Retrieve a single worker job with its status, progress, and result/error",
			description: "Retrieve a single worker job with its status, progress, and result/error.",
		},
	})
	.post("/jobs/:jobId/cancel", async ({ params, actor }) => await adminWorkerOperationsService.cancelItem(params.jobId, actor), {
		rateLimit: routeLimit("admin-workers-jobs-cancel", 30),
		params: JobIdParams,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_CONFLICT, 200: SuccessResponseSchema },
		detail: {
			operationId: "cancelAdminJob",
			summary: "Cancel a pending or running worker job",
			description: "Cancel a pending or running worker job.",
		},
	})

	.post("/jobs/:jobId/retry", async ({ params, actor }) => await adminWorkerOperationsService.retryItem(params.jobId, actor), {
		rateLimit: routeLimit("admin-workers-jobs-retry", 30),
		params: JobIdParams,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_CONFLICT, 200: WorkerRetryResponseSchema },
		detail: {
			operationId: "retryAdminJob",
			summary: "Re-enqueue a failed worker job as a new task with the same payload; the failed job stays in its history",
			description: "Re-enqueue a failed worker job as a new task with the same payload; the failed job stays in its history.",
		},
	})
	.get("/operations", async ({ query }) => await adminWorkerOperationsService.getOperations(query), {
		rateLimit: routeLimit("admin-workers-operations-list", 120),
		query: t.Composite([PaginationSchema, t.Object({ status: t.Optional(WorkerStatusFilterSchema) })]),
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 200: "admin.workerOperations" },
		detail: {
			operationId: "listAdminOperations",
			summary: "List worker operations with progress percent and status",
			description: "List worker operations with progress percent and status.",
		},
	})
	.post(
		"/operations/bulk-cancel",
		async ({ body, actor }) => {
			if (body?.dryRun === true) {
				const { count } = await adminWorkerOperationsService.previewCancelAllOperations();

				return { success: true as const, dryRun: true, cancelledCount: count };
			}

			const { count } = await adminWorkerOperationsService.cancelAllOperations(actor);

			return { success: true as const, dryRun: false, cancelledCount: count };
		},
		{
			rateLimit: routeLimit("admin-workers-operations-cancel-all", 10),
			body: CancelAllBodySchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 200: CancelAllResponseSchema },
			detail: {
				operationId: "bulkCancelAdminOperations",
				summary: "Cancel all active worker operations and their underlying jobs",
				description:
					"Cancel all active worker operations and their underlying jobs. With dryRun: true nothing is cancelled and the response counts the active operations.",
			},
		},
	)
	.post(
		"/operations/:operationId/resume",
		async ({ params, actor }) => await adminWorkerOperationsService.resumeOperation(params.operationId, actor),
		{
			params: OperationIdParams,
			rateLimit: routeLimit("admin-workers-operations-resume", 20),
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_CONFLICT, 200: ResumeWorkerOperationResponseSchema },
			detail: {
				operationId: "resumeAdminOperation",
				summary: "Re-enqueue the cancelled tasks of a stopped worker operation",
				description: "Re-enqueue the cancelled tasks of a stopped worker operation.",
			},
		},
	)
	.get("/operations/:operationId", async ({ params }) => await adminWorkerOperationsService.getOperation(params.operationId), {
		rateLimit: routeLimit("admin-workers-operations-get", 120),
		params: OperationIdParams,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: "admin.workerOperation" },
		detail: {
			operationId: "getAdminOperation",
			summary: "Retrieve a specific worker operation batch with progress counters",
			description: "Retrieve a specific worker operation batch with progress counters.",
		},
	})
	.get(
		"/operations/:operationId/jobs",
		async ({ params, query }) => await adminWorkerOperationsService.getOperationItems(params.operationId, query),
		{
			rateLimit: routeLimit("admin-workers-operations-jobs", 120),
			params: OperationIdParams,
			query: t.Composite([
				PaginationSchema,
				t.Object({
					status: t.Optional(WorkerJobStateSchema),
					q: t.Optional(t.String()),
				}),
			]),
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: "admin.workerOperationJobsResponse" },
			detail: {
				operationId: "listAdminOperationJobs",
				summary: "List paginated jobs belonging to an operation",
				description: "List paginated jobs belonging to an operation.",
			},
		},
	)
	.post(
		"/operations/:operationId/cancel",
		async ({ params, actor }) => await adminWorkerOperationsService.cancelOperation(params.operationId, actor),
		{
			rateLimit: routeLimit("admin-workers-operations-cancel", 20),
			params: OperationIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_CONFLICT, 200: SuccessResponseSchema },
			detail: {
				operationId: "cancelAdminOperation",
				summary: "Cancel an entire worker operation batch and all its underlying jobs",
				description: "Cancel an entire worker operation batch and all its underlying jobs.",
			},
		},
	);
