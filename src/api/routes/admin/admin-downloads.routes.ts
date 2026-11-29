import {
	AdminDownloadJobSchema,
	AdminDownloadJobsQuerySchema,
	AdminDownloadsResponseSchema,
	ProjectedResponseSchema,
	SuccessResponseSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";
import { routeLimit } from "@/api/middleware/rate-limit.middleware";
import { ROUTE_ERRORS } from "@/api/schemas/common.schema";
import { JobIdParams } from "@/api/schemas/route-params.schema";
import { downloadsService } from "@/modules/downloads/downloads.service";
import { getPermissions } from "@/services/auth/permission.service";
import { adminShell } from "./admin-shell.routes";

const AutoDeletePreviewSchema = t.Object({
	count: t.Integer({ minimum: 0 }),
	retentionDays: t.Integer({ minimum: 0, maximum: 365 }),
});

/** The admin download page keeps its status counters, but each job may be field-projected. */
const ProjectedDownloadsResponseSchema = t.Object({
	...AdminDownloadsResponseSchema.properties,
	data: t.Array(ProjectedResponseSchema(AdminDownloadJobSchema)),
});

export const adminDownloadsRoutes = adminShell({ prefix: "/downloads", tags: ["Admin"] })
	.get("/jobs", async ({ query, user }) => await downloadsService.listAllPage(query, getPermissions(user)), {
		rateLimit: routeLimit("admin-downloads-jobs", 60),
		query: AdminDownloadJobsQuerySchema,
		response: { ...ROUTE_ERRORS.ADMIN, 200: ProjectedDownloadsResponseSchema },
		detail: {
			description: "Page through all users' download jobs (admin overview), optionally filtered by status, with the counts per status.",
		},
	})
	.get("/auto-delete/preview", async () => await downloadsService.previewAutoDeleteWatched(), {
		rateLimit: routeLimit("admin-downloads-auto-delete-preview", 30),
		response: { ...ROUTE_ERRORS.ADMIN, 200: AutoDeletePreviewSchema },
		detail: { description: "Count the finished downloads the daily watched-retention sweep would delete right now (admin)." },
	})
	.delete("/jobs/:jobId", async ({ params }) => await downloadsService.delete(params.jobId), {
		rateLimit: routeLimit("admin-downloads-delete", 30),
		params: JobIdParams,
		response: { 200: SuccessResponseSchema, 404: "error.response" },
		detail: { description: "Delete any user's download job and file (admin)." },
	});
