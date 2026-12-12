import {
	AdminDownloadJobSchema,
	AdminDownloadJobsQuerySchema,
	AdminDownloadsResponseSchema,
	AutoDeletePreviewSchema,
	ProjectedResponseSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { adminShell } from "@/api/routes/admin/admin-shell.routes";
import { ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { JobIdParams } from "@/api/schemas/common/route-params.schema";
import { downloadsService } from "@/modules/downloads/downloads.service";
import { getPermissions } from "@/services/auth/permissions/permission.service";

/** The admin download page keeps its status counters, but each job may be field-projected. */
const ProjectedDownloadsResponseSchema = t.Object({
	...AdminDownloadsResponseSchema.properties,
	data: t.Array(ProjectedResponseSchema(AdminDownloadJobSchema)),
});

export const adminDownloadsRoutes = adminShell({ prefix: "/downloads" })
	.get("/", async ({ query, user }) => await downloadsService.listAllPage(query, getPermissions(user)), {
		rateLimit: routeLimit("admin-downloads-jobs", 60),
		query: AdminDownloadJobsQuerySchema,
		response: { ...ROUTE_ERRORS.ADMIN, 200: ProjectedDownloadsResponseSchema },
		detail: {
			description: "Page through all users' download jobs (admin overview), optionally filtered by status, with the counts per status.",
		},
	})
	.get("/auto-delete", async () => await downloadsService.previewAutoDeleteWatched(), {
		rateLimit: routeLimit("admin-downloads-auto-delete-preview", 30),
		response: { ...ROUTE_ERRORS.ADMIN, 200: AutoDeletePreviewSchema },
		detail: { description: "Count the finished downloads the daily watched-retention sweep would delete right now (admin)." },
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
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 204: t.Null() },
			detail: { description: "Delete any user's download job and file (admin)." },
		},
	);
