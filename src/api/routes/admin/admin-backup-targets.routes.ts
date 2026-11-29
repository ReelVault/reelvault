import { routeLimit } from "@/api/middleware/rate-limit.middleware";
import { BackupTargetIdParamsSchema, BackupTargetListSchema, BackupTargetResultSchema } from "@/api/schemas/admin-backup-targets.schema";
import { ROUTE_ERRORS } from "@/api/schemas/common.schema";
import { actorContext } from "@/api/utils/audit-context.utils";
import { recordAuditSafe } from "@/services/admin/admin-audit.service";
import { backupTargetsService } from "@/services/admin/backup-targets/backup-targets.service";
import { createLogger } from "@/utils/logger.utils";
import { adminShell } from "./admin-shell.routes";

const logger = createLogger("AdminBackupTargets");

function auditTarget(
	id: string,
	origin: string,
	result: unknown,
	user: { id: string; role: string } | null | undefined,
	request: Request,
): void {
	recordAuditSafe(
		{
			action: "update",
			resourceType: "backup_target",
			resourceId: id,
			summary: `origin: ${origin}`,
			after: result,
			context: actorContext({ user, request }),
		},
		logger,
	);
}

export const adminBackupTargetsRoutes = adminShell({ tags: ["Admin"] })
	.get("/backups/targets", () => backupTargetsService.list(), {
		rateLimit: routeLimit("admin-backup-targets-list", 60),
		response: { ...ROUTE_ERRORS.ADMIN, 200: BackupTargetListSchema },
		detail: { description: "List offsite backup targets with their last success, failure and age. Secrets are redacted." },
	})
	.post(
		"/backups/targets/:id/test",
		async ({ params, user, request, status }) => {
			const result = await backupTargetsService.test(params.id, request.signal);
			auditTarget(params.id, "test", result, user, request);

			return status(200, result);
		},
		{
			rateLimit: routeLimit("admin-backup-target-test", 10),
			params: BackupTargetIdParamsSchema,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: BackupTargetResultSchema },
			detail: { description: "Check connectivity to one offsite backup target without copying a backup." },
		},
	)
	.post(
		"/backups/targets/:id/run",
		async ({ params, user, request, status }) => {
			const result = await backupTargetsService.run(params.id, request.signal);
			auditTarget(params.id, "run", result, user, request);

			return status(200, result);
		},
		{
			rateLimit: routeLimit("admin-backup-target-run", 5),
			params: BackupTargetIdParamsSchema,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: BackupTargetResultSchema },
			detail: { description: "Replicate the latest verified backup to one target and apply that target's retention." },
		},
	);
