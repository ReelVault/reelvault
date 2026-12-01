import {
	DerivativesSummarySchema,
	TrickplayOrphanDeleteRequestSchema,
	TrickplayOrphanDeleteResultSchema,
	TrickplayStorageMigrationRequestSchema,
	TrickplayStorageMigrationResultSchema,
} from "@reelvault/sdk/common";
import { routeLimit } from "@/api/middleware/rate-limit.middleware";
import { ROUTE_ERRORS } from "@/api/schemas/common.schema";
import { actorContext } from "@/api/utils/audit-context.utils";
import { recordAuditSafe } from "@/services/admin/admin-audit.service";
import {
	deleteOrphanTrickplayDirectories,
	migrateTrickplayStorage,
	reportTrickplayStorage,
} from "@/services/trickplay/trickplay-storage-migration.service";
import { createLogger } from "@/utils/logger.utils";
import { adminShell } from "./admin-shell.routes";

const derivativesAuditLogger = createLogger("AdminDerivativesRoutes");

export const adminDerivativesRoutes = adminShell({ prefix: "/derivatives", tags: ["Admin"] })
	.get("/summary", async () => ({ trickplay: await reportTrickplayStorage() }), {
		response: { ...ROUTE_ERRORS.ADMIN, 200: DerivativesSummarySchema },
		detail: { description: "Where generated previews are stored and which old directories are unreachable." },
	})
	.post(
		"/trickplay/migrate",
		async ({ body, user, request }) => {
			const result = await migrateTrickplayStorage(body);
			if (!body.dryRun) {
				recordAuditSafe(
					{
						action: "update",
						resourceType: "trickplay",
						resourceId: "storage",
						summary: `${result.items.filter((item) => item.status === "moved").length} generation(s) moved to ${result.to}`,
						after: { to: result.to, libraryId: body.libraryId },
						context: actorContext({ user, request }),
					},
					derivativesAuditLogger,
				);
			}

			return result;
		},
		{
			rateLimit: routeLimit("admin-derivatives-trickplay-migrate", 5),
			body: TrickplayStorageMigrationRequestSchema,
			response: { ...ROUTE_ERRORS.ADMIN, 200: TrickplayStorageMigrationResultSchema },
			detail: { description: "Move trickplay generations between central and sidecar storage; dry run changes nothing." },
		},
	)
	.post(
		"/trickplay/orphans",
		async ({ body, user, request }) => {
			const result = await deleteOrphanTrickplayDirectories({ dryRun: body.dryRun, onlyPaths: body.paths });
			if (!result.dryRun) {
				recordAuditSafe(
					{
						action: "delete",
						resourceType: "trickplay",
						resourceId: "orphans",
						summary: `${result.deleted} orphan directory(ies) removed`,
						context: actorContext({ user, request }),
					},
					derivativesAuditLogger,
				);
			}

			return result;
		},
		{
			rateLimit: routeLimit("admin-derivatives-trickplay-orphans", 5),
			body: TrickplayOrphanDeleteRequestSchema,
			response: { ...ROUTE_ERRORS.ADMIN, 200: TrickplayOrphanDeleteResultSchema },
			detail: { description: "Preview or delete unreferenced trickplay directories; a dry run is the default." },
		},
	);
