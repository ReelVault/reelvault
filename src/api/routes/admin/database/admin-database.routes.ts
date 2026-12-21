import {
	AdminDatabaseBackupWithManifestListSchema,
	AdminDatabaseBackupWithManifestSchema,
	AdminDatabaseRestoreWithManifestSchema,
	BackupTargetIdParamsSchema,
	BackupTargetListSchema,
	BackupTargetResultSchema,
	DatabaseIntegritySchema,
	DatabaseMigrationStatusSchema,
	SuccessResponseSchema,
} from "@reelvault/sdk/common";
import { file } from "bun";
import { t } from "elysia";

import { ADMIN_MAINTENANCE_WINDOW_MS } from "@/api/api.constants";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { adminShell } from "@/api/routes/admin/admin-shell.routes";
import { BinaryResponseSchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { FileNameParams } from "@/api/schemas/common/route-params.schema";
import { confirmedRestorePreviewSchema, restoreConfirmBody } from "@/api/schemas/database/restore.schema";
import { attachmentResponse } from "@/api/utils/binary-response.utils";
import { DEFAULT_BACKUP_UPLOAD_MAX_BYTES } from "@/config/server/server.constants";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { backupTargetsService } from "@/services/admin/database/backup-targets/backup-targets.service";
import { databaseBackupService } from "@/services/admin/database/database-backup.service";
import { databaseMaintenanceService } from "@/services/admin/database/database-maintenance.service";
import { processDatabaseRestoreRequest } from "@/services/admin/database/database-restore-request.service";
import { acknowledgeRestoreResult, readUnacknowledgedRestoreResult } from "@/services/admin/database/restore-result.service";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

const databaseRestoreLogger = createLogger("AdminDatabaseRestore");
const backupTargetsLogger = createLogger("AdminBackupTargets");

function auditBackupTarget(id: string, origin: string, result: unknown, context: AdminAuditContext): void {
	recordAuditSafe(
		{
			action: "update",
			resourceType: "backup_target",
			resourceId: id,
			summary: `origin: ${origin}`,
			after: result,
			context,
		},
		backupTargetsLogger,
	);
}

/** The integrity check is cached; these headers make its age visible without changing the body. */
const INTEGRITY_CHECKED_AT_HEADER = "X-Admin-Integrity-Checked-At";
const INTEGRITY_STALE_HEADER = "X-Admin-Integrity-Stale";

const RestoreResultSchema = t.Object({
	fileName: t.String(),
	outcome: t.Union([t.Literal("completed"), t.Literal("failed")]),
	reverted: t.Boolean(),
	fingerprintMismatch: t.Boolean(),
	operationId: t.String(),
	preRestoreBackup: t.Nullable(t.String()),
	completedAt: t.String(),
	durationMs: t.Nullable(t.Number()),
	acknowledged: t.Boolean(),
});

function recordBackupCreated(backupFileName: string, sizeBytes: number, origin: string, context: AdminAuditContext): void {
	recordAuditSafe(
		{
			action: "create",
			resourceType: "database_backup",
			resourceId: backupFileName,
			summary: `origin: ${origin}`,
			after: { sizeBytes },
			context,
		},
		databaseRestoreLogger,
	);
}

export const adminDatabaseRoutes = adminShell()
	.get(
		"/database/restore-result",
		async () => {
			const notice = await readUnacknowledgedRestoreResult();
			if (!notice) {
				throw new DomainError("not_found", "No unacknowledged restore result", {
					code: "entity.not_found",
					params: { entityType: "database_restore_result" },
				});
			}

			return notice;
		},
		{
			rateLimit: routeLimit("admin-db-restore-result-get", 30),
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: RestoreResultSchema },
			detail: {
				operationId: "getAdminDatabaseRestoreResult",
				summary: "Read the persisted result of the last database restore",
				description:
					"Read the terminal result of the last database restore after restart: whether the swap completed or failed, whether the previous database was restored, and how long it took. Answers 404 once acknowledged or when there is none.",
			},
		},
	)
	.delete(
		"/database/restore-result",
		async () => {
			const existed = await acknowledgeRestoreResult();
			if (!existed) {
				throw new DomainError("not_found", "No unacknowledged restore result", {
					code: "entity.not_found",
					params: { entityType: "database_restore_result" },
				});
			}

			return { success: true };
		},
		{
			rateLimit: routeLimit("admin-db-restore-result-ack", 30),
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: SuccessResponseSchema },
			detail: {
				operationId: "deleteAdminDatabaseRestoreResult",
				summary: "Acknowledge the persisted restore result",
				description: "Acknowledge the persisted terminal result of the last database restore so it is shown only once.",
			},
		},
	)
	.get("/database/backups", async () => await databaseBackupService.listBackups(), {
		response: { ...ROUTE_ERRORS.ADMIN, 200: AdminDatabaseBackupWithManifestListSchema },
		detail: {
			operationId: "listAdminDatabaseBackups",
			summary: "List existing SQLite database backups",
			description: "List existing SQLite database backups.",
		},
	})
	.post(
		"/database/backups",
		async ({ request, status, actor }) => {
			if ((request.headers.get("content-type") ?? "").toLowerCase().startsWith("multipart/form-data")) {
				const backup = await databaseBackupService.uploadBackupStream(request);
				recordBackupCreated(backup.fileName, backup.sizeBytes, "upload", actor);

				return status(201, backup);
			}

			const backup = await databaseBackupService.createBackup({ kind: "manual" });
			recordBackupCreated(backup.fileName, backup.sizeBytes, "manual", actor);

			return status(201, backup);
		},
		{
			rateLimit: routeLimit("admin-db-backup", 5),
			// The handler reads the raw body itself for the streamed upload.
			parse: "none" as const,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 201: AdminDatabaseBackupWithManifestSchema },
			detail: {
				operationId: "createAdminDatabaseBackup",
				summary: "Create a database backup or store an upload",
				description:
					"Create an online SQLite database backup immediately using VACUUM INTO, or stream an uploaded SQLite backup (multipart `file`, capped by system.database.backupUploadMaxBytes) to staging after a SQLite check. Uploads are refused unless system.database.backupUploadEnabled is on.",
				requestBody: {
					required: true,
					description: `Multipart \`file\` SQLite backup; streamed to staging with a configurable ceiling (default ${DEFAULT_BACKUP_UPLOAD_MAX_BYTES} bytes).`,
					content: {
						"multipart/form-data": {
							schema: {
								type: "object",
								required: ["file"],
								properties: { file: { type: "string", format: "binary" } },
							},
						},
					},
				},
			},
		},
	)
	.get(
		"/database/backups/:fileName",
		async ({ params }) => {
			const backup = await databaseBackupService.findBackupFile(params.fileName);

			return attachmentResponse(file(backup.path), {
				filename: backup.fileName,
				contentType: "application/vnd.sqlite3",
				headers: { "Content-Length": String(backup.sizeBytes), "X-Backup-Manifest-Status": backup.manifestStatus },
			});
		},
		{
			rateLimit: routeLimit("admin-db-backup-download", 10),
			params: FileNameParams,
			// Attachment download: the handler returns a Response, not JSON.
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, ...BinaryResponseSchema },
			detail: {
				operationId: "getAdminDatabaseBackup",
				summary: "Download an existing SQLite database backup as a file",
				description:
					"Download an existing SQLite database backup as a file. `X-Backup-Manifest-Status` reports `valid`, `legacy` or `invalid`.",
			},
		},
	)
	.get("/database/migrations", async () => await databaseMaintenanceService.getMigrationStatus(), {
		rateLimit: routeLimit("admin-db-migrations", 30),
		response: { ...ROUTE_ERRORS.ADMIN, 200: DatabaseMigrationStatusSchema },
		detail: {
			operationId: "listAdminDatabaseMigrations",
			summary: "Migration folders shipped with this server, and how many the database has applied",
			description: "Migration folders shipped with this server, and how many the database has applied.",
		},
	})
	.get(
		"/database/integrity",
		async ({ set }) => {
			const { value, checkedAt, stale } = await databaseMaintenanceService.integrityWithFreshness();
			set.headers[INTEGRITY_CHECKED_AT_HEADER] = checkedAt;
			if (stale) set.headers[INTEGRITY_STALE_HEADER] = "1";

			return value;
		},
		{
			rateLimit: routeLimit("admin-db-integrity", 10),
			response: { ...ROUTE_ERRORS.ADMIN, 200: DatabaseIntegritySchema },
			detail: {
				operationId: "getAdminDatabaseIntegrity",
				summary: "SQLite's quick consistency check on the live database, cached for a short window",
				description:
					"SQLite's quick consistency check on the live database, cached for a short window. `X-Admin-Integrity-Checked-At` reports when the result was produced; `X-Admin-Integrity-Stale: 1` marks an expired result being refreshed in the background.",
			},
		},
	)
	.post("/database/optimize", async () => await databaseMaintenanceService.optimize(), {
		rateLimit: routeLimit("admin-db-optimize", 5),
		response: { ...ROUTE_ERRORS.ADMIN, 200: SuccessResponseSchema },
		detail: {
			operationId: "optimizeAdminDatabase",
			summary: "Merge FTS index segments and refresh SQLite's planner statistics (PRAGMA optimize)",
			description: "Merge FTS index segments and refresh SQLite's planner statistics (PRAGMA optimize).",
		},
	})
	.post(
		"/database/restore",
		async ({ body, user, request, actor, status }) => {
			const result = await processDatabaseRestoreRequest({
				fileName: body.fileName,
				force: body.force,
				pathRemap: body.pathRemap,
				dryRun: body.dryRun,
				confirmToken: body.confirmToken,
				actorUserId: user?.id ?? "",
				auditContext: actor,
				signal: request.signal,
				origin: "admin",
			});
			if (result.preview) return result.body;

			return status(202, result.body);
		},
		{
			rateLimit: routeLimit("admin-db-restore", 10, ADMIN_MAINTENANCE_WINDOW_MS),
			body: restoreConfirmBody,
			response: {
				400: "error.response",
				...ROUTE_ERRORS.ADMIN,
				409: "error.response",
				200: confirmedRestorePreviewSchema,
				202: AdminDatabaseRestoreWithManifestSchema,
			},
			detail: {
				operationId: "restoreAdminDatabase",
				summary: "Restore from an existing backup",
				description:
					"Restore from an existing backup. The default dry run validates the backup and reports what a restore would change without touching the live database — manifest status, row counts, migration direction, active streams, disk space and the library path remap plan — and issues a single-use `confirmToken` bound to the backup and options. `secretFingerprintMismatch` marks a backup sealed under another server secret (its stored secrets cannot be decrypted after the restore); `missingSecretFingerprint` marks one with no fingerprint to compare (legacy or uploaded). `dryRun: false` with that token queues the restore (202); a 1.6 client sending that token without `dryRun` queues it too. Refuses an invalid manifest, a newer schema or an invalid mapping with a stable error code; a missing, expired or stale token is refused with 409. The manifest's checksum, size and migration tags are verified before the swap; an invalid manifest is refused and a newer schema is refused rather than downgraded. An optional `pathRemap` array rewrites library and media paths in the staged copy only. The current database is backed up first. The server shuts down, a detached helper swaps the database file and relaunches — expect a restart. Refused while streams are active unless `force` is set.",
			},
		},
	)
	.delete(
		"/database/backups/:fileName",
		async ({ params, actor }) => {
			const success = await databaseBackupService.deleteBackup(params.fileName);
			if (success) {
				recordAuditSafe(
					{
						action: "delete",
						resourceType: "database_backup",
						resourceId: params.fileName,
						summary: "origin: manual",
						context: actor,
					},
					databaseRestoreLogger,
				);
			}

			return { success };
		},
		{
			rateLimit: routeLimit("admin-db-backup-delete", 10),
			params: FileNameParams,
			response: {
				400: "error.response",
				...ROUTE_ERRORS.ADMIN,
				200: SuccessResponseSchema,
			},
			detail: {
				operationId: "deleteAdminDatabaseBackup",
				summary: "Delete an existing database backup",
				description: "Delete an existing database backup.",
			},
		},
	)
	.get("/backup-targets", () => backupTargetsService.list(), {
		rateLimit: routeLimit("admin-backup-targets-list", 60),
		response: { ...ROUTE_ERRORS.ADMIN, 200: BackupTargetListSchema },
		detail: {
			operationId: "listAdminBackupTargets",
			summary: "List offsite backup targets with their last success, failure and age",
			description: "List offsite backup targets with their last success, failure and age. Secrets are redacted.",
		},
	})
	.post(
		"/backup-targets/:id/test",
		async ({ params, request, actor, status }) => {
			const result = await backupTargetsService.test(params.id, request.signal);
			auditBackupTarget(params.id, "test", result, actor);

			return status(200, result);
		},
		{
			rateLimit: routeLimit("admin-backup-target-test", 10),
			params: BackupTargetIdParamsSchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: BackupTargetResultSchema },
			detail: {
				operationId: "testAdminBackupTarget",
				summary: "Check connectivity to one offsite backup target without copying a backup",
				description: "Check connectivity to one offsite backup target without copying a backup.",
			},
		},
	)
	.post(
		"/backup-targets/:id/run",
		async ({ params, request, actor, status }) => {
			const result = await backupTargetsService.run(params.id, request.signal);
			auditBackupTarget(params.id, "run", result, actor);

			return status(200, result);
		},
		{
			rateLimit: routeLimit("admin-backup-target-run", 5),
			params: BackupTargetIdParamsSchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: BackupTargetResultSchema },
			detail: {
				operationId: "runAdminBackupTarget",
				summary: "Replicate the latest verified backup to one target and apply that target's retention",
				description: "Replicate the latest verified backup to one target and apply that target's retention.",
			},
		},
	);
