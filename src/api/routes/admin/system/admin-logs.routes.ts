import {
	AdminLogEntrySchema,
	AdminLogFileInfoSchema,
	AdminLogsPageSchema,
	AdminLogsQuerySchema,
	LogCleanupResultSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";

import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { adminShell } from "@/api/routes/admin/admin-shell.routes";
import { BinaryResponseSchema, projectedResponseSchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { LogFileParams } from "@/api/schemas/common/route-params.schema";
import { attachmentResponse } from "@/api/utils/binary-response.utils";
import { adminLogsService } from "@/services/admin/admin-logs/admin-logs.service";

/** The log page keeps its tail metadata next to the log lines. */
const AdminLogsListPageSchema = t.Object({
	...AdminLogsPageSchema.properties,
	data: t.Array(projectedResponseSchema(AdminLogEntrySchema)),
});

export const adminLogsRoutes = adminShell()
	.get("/log-files", async () => await adminLogsService.listLogFiles(), {
		response: { ...ROUTE_ERRORS.ADMIN, 200: t.Array(AdminLogFileInfoSchema) },
		detail: {
			operationId: "listAdminLogFiles",
			summary: "Retrieve a list of all server and FFmpeg log files",
			description: "Retrieve a list of all server and FFmpeg log files.",
		},
	})
	.get("/logs", async ({ query }) => await adminLogsService.getLogs(query), {
		query: AdminLogsQuerySchema,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 200: AdminLogsListPageSchema },
		detail: {
			operationId: "listAdminLogs",
			summary: "Retrieve server log entries with level filtering, search, and pagination",
			description: "Retrieve server log entries with level filtering, search, and pagination.",
		},
	})
	.get(
		"/log-files/bundle",
		async ({ request }) => {
			const { data, filename } = await adminLogsService.getLogBundle(request.signal);

			return attachmentResponse(new Blob([data]), { filename, contentType: "application/zip" });
		},
		{
			rateLimit: routeLimit("admin-logs-bundle", 3),
			response: { ...ROUTE_ERRORS.ADMIN, ...BinaryResponseSchema },
			detail: {
				operationId: "getAdminLogFilesBundle",
				summary: "Download every log file (rotated and debug included) as a zip archive for a support request",
				description: "Download every log file (rotated and debug included) as a zip archive for a support request.",
			},
		},
	)
	.get(
		"/log-files/:fileId",
		async ({ params }) => {
			const { file, filename } = await adminLogsService.getLogFileDownloadContent(params.fileId === "current" ? undefined : params.fileId);

			return attachmentResponse(file, { filename, contentType: "text/plain; charset=utf-8" });
		},
		{
			params: LogFileParams,
			rateLimit: routeLimit("admin-logs-download", 10),
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, ...BinaryResponseSchema },
			detail: {
				operationId: "getLogFile",
				summary: "Download a log file",
				description: "Download a log file as plain text. The id `current` names the active server log.",
			},
		},
	)
	.delete(
		"/log-files/:fileId",
		async ({ params, actor, set }) => {
			await adminLogsService.deleteLogFile(params.fileId, actor);
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("admin-logs-delete", 10),
			params: LogFileParams,
			response: {
				400: "error.response",
				...ROUTE_ERRORS.ADMIN_NOT_FOUND,
				204: t.Null(),
			},
			detail: {
				operationId: "deleteAdminLogFile",
				summary: "Delete a server or FFmpeg log file",
				description: "Delete a server or FFmpeg log file.",
			},
		},
	)
	.post(
		"/log-files/bulk-delete",
		async ({ body, request, actor }) => {
			const dryRun = body.dryRun === true;
			const result = await adminLogsService.purgeOldLogs(body.olderThanDays, actor, request.signal, dryRun);

			return { ...result, dryRun };
		},
		{
			rateLimit: routeLimit("admin-logs-cleanup", 10),
			body: t.Object({
				olderThanDays: t.Optional(
					t.Integer({
						minimum: 1,
						maximum: 365,
						description: "Delete log files older than this many days (defaults to the configured retention).",
					}),
				),
				dryRun: t.Optional(t.Boolean({ description: "Count the log files that would be removed without removing them." })),
			}),
			response: {
				200: LogCleanupResultSchema,
				...ROUTE_ERRORS.VALIDATED_ADMIN,
			},
			detail: {
				operationId: "bulkDeleteLogFiles",
				summary: "Delete old log files",
				description: "Purge log files older than the given number of days (or the configured retention).",
			},
		},
	);
