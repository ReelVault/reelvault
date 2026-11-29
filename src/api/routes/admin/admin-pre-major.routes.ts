import { routeLimit } from "@/api/middleware/rate-limit.middleware";
import { AdminPreMajorChecklistSchema } from "@/api/schemas/admin-pre-major.schema";
import { ROUTE_ERRORS } from "@/api/schemas/common.schema";
import { preMajorChecklistService } from "@/services/admin/pre-major-checklist.service";
import { adminShell } from "./admin-shell.routes";

/** A read-only major-upgrade checklist: backup validity, active streams, migrations and catalog counts. */
export const adminPreMajorRoutes = adminShell({ tags: ["Admin"] }).get(
	"/pre-major-checklist",
	async () => await preMajorChecklistService.getChecklist(),
	{
		rateLimit: routeLimit("admin-pre-major-checklist", 30),
		response: { ...ROUTE_ERRORS.ADMIN, 200: AdminPreMajorChecklistSchema },
		detail: {
			description:
				"Read-only pre-major readiness checklist: verified backup age, active stream count, pending migrations, watched-history and catalog counts, and disk usage, with an overall ready flag and stable blocking reason codes.",
		},
	},
);
