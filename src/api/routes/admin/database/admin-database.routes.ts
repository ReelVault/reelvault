import {
	AdminDatabaseBackupWithManifestListSchema,
	AdminDatabaseBackupWithManifestSchema,
	AdminDatabaseRestorePreviewSchema,
	AdminDatabaseRestoreWithManifestSchema,
	BackupTargetIdParamsSchema,
	BackupTargetListSchema,
	BackupTargetResultSchema,
	DatabaseMigrationStatusSchema,
	LibraryPathMappingSchema,
	SuccessResponseSchema,
} from "@reelvault/sdk/common";
import { file } from "bun";
import { t } from "elysia";
import { ADMIN_MAINTENANCE_WINDOW_MS } from "@/api/api.constants";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { adminShell } from "@/api/routes/admin/admin-shell.routes";
import { BinaryResponseSchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { FileNameParams } from "@/api/schemas/common/route-params.schema";
import { attachmentResponse } from "@/api/utils/binary-response.utils";
import { env } from "@/config/env.config";
import { MAX_REQUEST_BODY_BYTES } from "@/config/server/server.constants";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { hashBackupFile } from "@/services/admin/database/backup-file-hash.utils";
import { backupTargetsService } from "@/services/admin/database/backup-targets/backup-targets.service";
import { databaseBackupService } from "@/services/admin/database/database-backup.service";
import { databaseMaintenanceService } from "@/services/admin/database/database-maintenance.service";
import { databaseRestoreService, type RestorePreview } from "@/services/admin/database/database-restore.service";
import { consumeConfirmation, issueConfirmation, verifyConfirmation } from "@/services/admin/database/maintenance-confirmation.service";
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

const restoreBody = t.Object({
	fileName: t.String({ minLength: 1 }),
	force: t.Optional(t.Boolean()),
	pathRemap: t.Optional(t.Array(LibraryPathMappingSchema)),
});

const restoreConfirmBody = t.Object({
	...restoreBody.properties,
	// Optional in the schema so a missing token is answered by the confirmation service's 409 code.
	confirmToken: t.Optional(t.String()),
});

const confirmedRestorePreviewSchema = t.Object({
	...AdminDatabaseRestorePreviewSchema.properties,
	confirmToken: t.String(),
	expiresAt: t.String(),
	operationId: t.String(),
});

/** Re-derives the state a preview described, so a token cannot outlive a change to the backup. */
async function restoreFingerprint(preview: RestorePreview, force: boolean): Promise<string> {
	const backup = await databaseBackupService.findBackupFile(preview.fileName);
	const { sha256 } = await hashBackupFile(backup.path);

	return JSON.stringify({
		fileName: preview.fileName,
		sha256,
		sizeBytes: preview.backup.sizeBytes,
		migrationTags: preview.backup.migrationTags,
		manifestStatus: preview.manifestStatus,
		force,
		pathRemap: preview.pathRemap.mappings,
	});
}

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
	.get("/database/backups", async () => await databaseBackupService.listBackups(), {
		response: { ...ROUTE_ERRORS.ADMIN, 200: AdminDatabaseBackupWithManifestListSchema },
		detail: {
			description: "List existing SQLite database backups.",
		},
	})
	.post(
		"/database/backups",
		async ({ status, actor }) => {
			const backup = await databaseBackupService.createBackup();
			recordBackupCreated(backup.fileName, backup.sizeBytes, "manual", actor);

			return status(201, backup);
		},
		{
			rateLimit: routeLimit("admin-db-backup", 5),
			response: { ...ROUTE_ERRORS.ADMIN, 201: AdminDatabaseBackupWithManifestSchema },
			detail: {
				description: "Create an online SQLite database backup immediately using VACUUM INTO.",
			},
		},
	)
	.post(
		"/database/backups/upload",
		async ({ body, status, actor }) => {
			const backup = await databaseBackupService.uploadBackup(body.file);
			recordBackupCreated(backup.fileName, backup.sizeBytes, "upload", actor);

			return status(201, backup);
		},
		{
			rateLimit: routeLimit("admin-db-backup-upload", 5),
			body: t.Object({ file: t.File({ maxSize: MAX_REQUEST_BODY_BYTES }) }),
			response: { ...ROUTE_ERRORS.ADMIN, 201: AdminDatabaseBackupWithManifestSchema },
			detail: {
				description: "Store an uploaded SQLite backup after a SQLite check. Refused unless system.database.backupUploadEnabled is on.",
			},
		},
	)
	.get(
		"/database/backups/:fileName/download",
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
			response: { ...ROUTE_ERRORS.ADMIN, ...BinaryResponseSchema },
			detail: {
				description:
					"Download an existing SQLite database backup as a file. `X-Backup-Manifest-Status` reports `valid`, `legacy` or `invalid`.",
			},
		},
	)
	.get("/database/migrations", async () => await databaseMaintenanceService.getMigrationStatus(), {
		rateLimit: routeLimit("admin-db-migrations", 30),
		response: { ...ROUTE_ERRORS.ADMIN, 200: DatabaseMigrationStatusSchema },
		detail: { description: "Migration folders shipped with this server, and how many the database has applied." },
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
			response: { ...ROUTE_ERRORS.ADMIN, 200: t.Object({ ok: t.Boolean(), messages: t.Array(t.String()) }) },
			detail: {
				description:
					"SQLite's quick consistency check on the live database, cached for a short window. `X-Admin-Integrity-Checked-At` reports when the result was produced; `X-Admin-Integrity-Stale: 1` marks an expired result being refreshed in the background.",
			},
		},
	)
	.post("/database/optimize", async () => await databaseMaintenanceService.optimize(), {
		rateLimit: routeLimit("admin-db-optimize", 5),
		response: { ...ROUTE_ERRORS.ADMIN, 200: SuccessResponseSchema },
		detail: {
			description: "Merge FTS index segments and refresh SQLite's planner statistics (PRAGMA optimize).",
		},
	})
	.post(
		"/database/restore/preview",
		async ({ body, user }) => {
			const preview = await databaseRestoreService.preview(body.fileName, env.ROOT_DIR, env.DB_FILE_NAME, {
				force: body.force,
				pathRemap: body.pathRemap,
			});
			const confirmation = issueConfirmation({
				action: "database-restore",
				actorUserId: user?.id ?? "",
				fingerprint: await restoreFingerprint(preview, body.force === true),
				plan: preview,
			});

			return {
				...preview,
				confirmToken: confirmation.confirmToken,
				expiresAt: confirmation.expiresAt,
				operationId: confirmation.operationId,
			};
		},
		{
			rateLimit: routeLimit("admin-db-restore-preview", 10, ADMIN_MAINTENANCE_WINDOW_MS),
			body: restoreBody,
			response: { ...ROUTE_ERRORS.ADMIN, 200: confirmedRestorePreviewSchema },
			detail: {
				description:
					"Validate a backup and report what a restore would change without touching the live database: manifest status, row counts, migration direction, active streams, disk space and the library path remap plan. Also issues a single-use `confirmToken`, bound to the backup and the requested options, that `/database/restore` must present. Refuses an invalid manifest, a newer schema or an invalid mapping with a stable error code. Read-only, so it is not audited.",
			},
		},
	)
	.post(
		"/database/restore",
		async ({ body, user, request, actor, status }) => {
			const preview = await databaseRestoreService.preview(body.fileName, env.ROOT_DIR, env.DB_FILE_NAME, {
				force: body.force,
				pathRemap: body.pathRemap,
			});
			const verification = {
				token: body.confirmToken,
				action: "database-restore" as const,
				actorUserId: user?.id ?? "",
				fingerprint: await restoreFingerprint(preview, body.force === true),
			};
			verifyConfirmation(verification);
			const operationId = consumeConfirmation(verification);
			const result = await databaseRestoreService.restore(body.fileName, env.ROOT_DIR, env.DB_FILE_NAME, process.cwd(), {
				force: body.force,
				pathRemap: body.pathRemap,
				signal: request.signal,
				operationId,
				actorUserId: user?.id ?? "",
			});
			recordAuditSafe(
				{
					action: "update",
					resourceType: "database_restore",
					resourceId: body.fileName,
					after: { restarting: result.restarting, operationId },
					context: actor,
				},
				databaseRestoreLogger,
			);

			return status(202, result);
		},
		{
			rateLimit: routeLimit("admin-db-restore", 3, ADMIN_MAINTENANCE_WINDOW_MS),
			body: restoreConfirmBody,
			response: { ...ROUTE_ERRORS.ADMIN, 409: "error.response", 202: AdminDatabaseRestoreWithManifestSchema },
			detail: {
				description:
					"Queue a database restore from an existing backup. Requires the single-use `confirmToken` from a preview of the same backup and options; a missing, expired or stale token is refused with 409. The manifest's checksum, size and migration tags are verified before the swap; an invalid manifest is refused and a newer schema is refused rather than downgraded. An optional `pathRemap` array rewrites library and media paths in the staged copy only. The current database is backed up first. The server shuts down, a detached helper swaps the database file and relaunches — expect a restart. Refused while streams are active unless `force` is set.",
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
				...ROUTE_ERRORS.ADMIN,
				200: SuccessResponseSchema,
			},
			detail: {
				description: "Delete an existing database backup.",
			},
		},
	)
	.get("/backups/targets", () => backupTargetsService.list(), {
		rateLimit: routeLimit("admin-backup-targets-list", 60),
		response: { ...ROUTE_ERRORS.ADMIN, 200: BackupTargetListSchema },
		detail: { description: "List offsite backup targets with their last success, failure and age. Secrets are redacted." },
	})
	.post(
		"/backups/targets/:id/test",
		async ({ params, request, actor, status }) => {
			const result = await backupTargetsService.test(params.id, request.signal);
			auditBackupTarget(params.id, "test", result, actor);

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
		async ({ params, request, actor, status }) => {
			const result = await backupTargetsService.run(params.id, request.signal);
			auditBackupTarget(params.id, "run", result, actor);

			return status(200, result);
		},
		{
			rateLimit: routeLimit("admin-backup-target-run", 5),
			params: BackupTargetIdParamsSchema,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: BackupTargetResultSchema },
			detail: { description: "Replicate the latest verified backup to one target and apply that target's retention." },
		},
	);
