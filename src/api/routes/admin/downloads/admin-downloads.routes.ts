import {
	AdminDownloadJobSchema,
	AdminDownloadJobsQuerySchema,
	AdminDownloadsResponseSchema,
	AutoDeletePreviewSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";

import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { adminShell } from "@/api/routes/admin/admin-shell.routes";
import { projectedResponseSchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { JobIdParams } from "@/api/schemas/common/route-params.schema";
import { downloadsService } from "@/modules/downloads/downloads.service";
import { getPermissions } from "@/services/auth/permissions/permission.service";

/** The admin download page keeps its status counters next to the job rows. */
const AdminDownloadsListSchema = t.Object({
	...AdminDownloadsResponseSchema.properties,
	data: t.Array(projectedResponseSchema(AdminDownloadJobSchema)),
});

export const adminDownloadsRoutes = adminShell({ prefix: "/downloads" })
	.get("/", async ({ query, user }) => await downloadsService.listAllPage(query, getPermissions(user)), {
		rateLimit: routeLimit("admin-downloads-jobs", 60),
		query: AdminDownloadJobsQuerySchema,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 200: AdminDownloadsListSchema },
		detail: {
			operationId: "listAdminDownloads",
			summary: "List all users' download jobs",
			description: "Page through all users' download jobs (admin overview), optionally filtered by status, with the counts per status.",
		},
	})
	.get("/auto-delete", async () => await downloadsService.previewAutoDeleteWatched(), {
		rateLimit: routeLimit("admin-downloads-auto-delete-preview", 30),
		response: { ...ROUTE_ERRORS.ADMIN, 200: AutoDeletePreviewSchema },
		detail: {
			operationId: "getAdminDownloadsAutoDelete",
			summary: "Count the finished downloads the daily watched-retention sweep would delete right now (admin)",
			description: "Count the finished downloads the daily watched-retention sweep would delete right now (admin).",
		},
	})
	.delete(
		"/:jobId",
		async ({ params, set }) => {
			await downloadsService.delete(params.jobId);
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("admin-downloads-delete", 30),
			params: JobIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "deleteAdminDownload",
				summary: "Delete any user's download job and file (admin)",
				description: "Delete any user's download job and file (admin).",
			},
		},
	);
