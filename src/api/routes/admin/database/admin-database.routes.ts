import {
	AdminDatabaseBackupWithManifestListSchema,
	AdminDatabaseBackupWithManifestSchema,
	AdminDatabaseRestorePreviewSchema,
	AdminDatabaseRestoreWithManifestSchema,
	BackupTargetIdParamsSchema,
	BackupTargetListSchema,
	BackupTargetResultSchema,
	DatabaseIntegritySchema,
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
import { backupTargetsService } from "@/services/admin/database/backup-targets/backup-targets.service";
import { databaseBackupService } from "@/services/admin/database/database-backup.service";
import { databaseMaintenanceService } from "@/services/admin/database/database-maintenance.service";
import { databaseRestoreService } from "@/services/admin/database/database-restore.service";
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
	fileName: t.String({ minLength: 1, maxLength: 255 }),
	force: t.Optional(t.Boolean()),
	pathRemap: t.Optional(t.Array(LibraryPathMappingSchema)),
});

const restoreConfirmBody = t.Object({
	...restoreBody.properties,
	// Optional in the schema so a missing token is answered by the confirmation service's 409 code.
	confirmToken: t.Optional(t.String()),
	dryRun: t.Optional(
		t.Boolean({
			description:
				"Validate the restore and return its plan with a confirm token; the default. Pass false, with the token, to restore. A token sent without this field (a 1.6 client) also restores.",
		}),
	),
});

/** The 1.7 contract previews unless `dryRun: false`; a 1.6 apply sends its `confirmToken` with no `dryRun`. */
function isRestorePreview(dryRun: boolean | undefined, confirmToken: string | undefined): boolean {
	return dryRun === true || (dryRun === undefined && confirmToken === undefined);
}

const confirmedRestorePreviewSchema = t.Object({
	...AdminDatabaseRestorePreviewSchema.properties,
	// Server-side fields the SDK preview schema does not carry yet; a client ignores what it does not know.
	secretFingerprintMismatch: t.Boolean(),
	missingSecretFingerprint: t.Boolean(),
	confirmToken: t.String(),
	expiresAt: t.String(),
	operationId: t.String(),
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
		async ({ body, status, actor }) => {
			if (body?.file) {
				const backup = await databaseBackupService.uploadBackup(body.file);
				recordBackupCreated(backup.fileName, backup.sizeBytes, "upload", actor);

				return status(201, backup);
			}

			const backup = await databaseBackupService.createBackup();
			recordBackupCreated(backup.fileName, backup.sizeBytes, "manual", actor);

			return status(201, backup);
		},
		{
			rateLimit: routeLimit("admin-db-backup", 5),
			body: t.Optional(t.Object({ file: t.File({ maxSize: MAX_REQUEST_BODY_BYTES }) })),
			response: { ...ROUTE_ERRORS.ADMIN, 201: AdminDatabaseBackupWithManifestSchema },
			detail: {
				operationId: "createAdminDatabaseBackup",
				summary: "Create a database backup or store an upload",
				description:
					"Create an online SQLite database backup immediately using VACUUM INTO, or store an uploaded SQLite backup (multipart `file`) after a SQLite check. Uploads are refused unless system.database.backupUploadEnabled is on.",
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
			response: { ...ROUTE_ERRORS.ADMIN, ...BinaryResponseSchema },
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
			const { preview, fingerprint } = await databaseRestoreService.previewWithFingerprint(body.fileName, env.ROOT_DIR, env.DB_FILE_NAME, {
				force: body.force,
				pathRemap: body.pathRemap,
			});
			if (isRestorePreview(body.dryRun, body.confirmToken)) {
				const confirmation = issueConfirmation({
					action: "database-restore",
					actorUserId: user?.id ?? "",
					fingerprint,
					plan: preview,
				});

				return {
					...preview,
					confirmToken: confirmation.confirmToken,
					expiresAt: confirmation.expiresAt,
					operationId: confirmation.operationId,
				};
			}

			const verification = {
				token: body.confirmToken,
				action: "database-restore" as const,
				actorUserId: user?.id ?? "",
				fingerprint,
			};
			const { operationId } = verifyConfirmation(verification);
			const result = await databaseRestoreService.restore(body.fileName, env.ROOT_DIR, env.DB_FILE_NAME, process.cwd(), {
				force: body.force,
				pathRemap: body.pathRemap,
				signal: request.signal,
				operationId,
				actorUserId: user?.id ?? "",
				// Consumed atomically after the restore guards pass and before the first write/restart, so a
				// stream-blocked attempt keeps the token while a replay or expiry cannot race the queued restart.
				onValidated: () => {
					consumeConfirmation(verification);
				},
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
			rateLimit: routeLimit("admin-db-restore", 10, ADMIN_MAINTENANCE_WINDOW_MS),
			body: restoreConfirmBody,
			response: {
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
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: BackupTargetResultSchema },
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
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: BackupTargetResultSchema },
			detail: {
				operationId: "runAdminBackupTarget",
				summary: "Replicate the latest verified backup to one target and apply that target's retention",
				description: "Replicate the latest verified backup to one target and apply that target's retention.",
			},
		},
	);
