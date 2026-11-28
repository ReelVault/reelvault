import {
	AdminLogEntrySchema,
	AdminLogFileInfoSchema,
	AdminLogsPageSchema,
	AdminLogsQuerySchema,
	ProjectedResponseSchema,
	SuccessResponseSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";
import { routeLimit } from "@/api/middleware/rate-limit.middleware";
import { BinaryResponseSchema, ROUTE_ERRORS } from "@/api/schemas/common.schema";
import { LogFileQuery } from "@/api/schemas/route-params.schema";
import { actorContext } from "@/api/utils/audit-context.utils";
import { attachmentResponse } from "@/api/utils/binary-response.utils";
import { adminLogsService } from "@/services/admin/admin-logs.service";
import { adminShell } from "./admin-shell.routes";

/** The log page keeps its tail metadata, but each line may be field-projected. */
const ProjectedAdminLogsPageSchema = t.Object({
	...AdminLogsPageSchema.properties,
	data: t.Array(ProjectedResponseSchema(AdminLogEntrySchema)),
});

export const adminLogsRoutes = adminShell({ tags: ["Admin"] })
	.get("/logs/files", async () => await adminLogsService.listLogFiles(), {
		response: { ...ROUTE_ERRORS.ADMIN, 200: t.Array(AdminLogFileInfoSchema) },
		detail: {
			description: "Retrieve a list of all server and FFmpeg log files.",
		},
	})
	.get("/logs", async ({ query }) => await adminLogsService.getLogs(query), {
		query: AdminLogsQuerySchema,
		response: { ...ROUTE_ERRORS.ADMIN, 200: ProjectedAdminLogsPageSchema },
		detail: {
			description: "Retrieve server log entries with level filtering, search, and pagination.",
		},
	})
	.get(
		"/logs/bundle",
		async ({ request }) => {
			const { data, filename } = await adminLogsService.getLogBundle(request.signal);

			return attachmentResponse(new Blob([data]), { filename, contentType: "application/zip" });
		},
		{
			rateLimit: routeLimit("admin-logs-bundle", 3),
			response: { ...ROUTE_ERRORS.ADMIN, ...BinaryResponseSchema },
			detail: {
				description: "Download every log file (rotated and debug included) as a zip archive for a support request.",
			},
		},
	)
	.get(
		"/logs/download",
		async ({ query }) => {
			const { file, filename } = await adminLogsService.getLogFileDownloadContent(query.fileId);

			return attachmentResponse(file, { filename, contentType: "text/plain; charset=utf-8" });
		},
		{
			query: LogFileQuery,
			rateLimit: routeLimit("admin-logs-download", 10),
			response: { ...ROUTE_ERRORS.ADMIN, ...BinaryResponseSchema },
			detail: {
				description: "Download a specific log file as plain text.",
			},
		},
	)
	.delete(
		"/logs",
		async ({ query, user, request }) => await adminLogsService.deleteLogFile(query.fileId, actorContext({ user, request })),
		{
			query: t.Object({
				fileId: t.String({ minLength: 1, description: "Path or identifier of the log file to delete." }),
			}),
			response: {
				...ROUTE_ERRORS.ADMIN_NOT_FOUND,
				200: SuccessResponseSchema,
			},
			detail: {
				description: "Delete a server or FFmpeg log file.",
			},
		},
	)
	.delete(
		"/logs/cleanup",
		async ({ query, user, request }) => {
			const dryRun = query.dryRun === true;
			const result = await adminLogsService.purgeOldLogs(query.retentionDays, actorContext({ user, request }), request.signal, dryRun);

			return { ...result, dryRun };
		},
		{
			query: t.Object({
				retentionDays: t.Optional(
					t.Numeric({ minimum: 1, maximum: 365, description: "Number of retention days (defaults to configured setting)." }),
				),
				dryRun: t.Optional(t.BooleanString({ description: "Count the log files that would be removed without removing them." })),
			}),
			response: {
				200: t.Object({
					scannedCount: t.Integer(),
					deletedCount: t.Integer(),
					freedBytes: t.Number(),
					retentionDays: t.Integer(),
					dryRun: t.Boolean(),
				}),
				...ROUTE_ERRORS.ADMIN,
			},
			detail: {
				description: "Purge log files older than the specified retention days (or configured default).",
			},
		},
	);
