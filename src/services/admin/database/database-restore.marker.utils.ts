import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { env } from "@/config/env.config";
import { FS_STAT_TIMEOUT_MS } from "@/config/server/server.constants";
import { RESTORE_MARKER_FILE_NAME } from "@/integrations/drizzle-orm/restore-marker.recovery";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import { withTimeout } from "@/utils/async/promise.utils";
import { secretFingerprint } from "@/utils/crypto/crypto.utils";
import { deleteFile } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { isNonEmptyString, isRecord } from "@/utils/types/type.utils";

import { hashSqliteContentFile } from "./backup-file-hash.utils";
import { publishMaintenanceProgress } from "./maintenance-progress.publisher";

/** Written before the detached swap: the restarted server reads it and reports the outcome. */
export interface RestoreMarker {
	fileName: string;
	actorUserId: string;
	operationId: string;
	outcome: "pending" | "completed" | "failed";
	/** Database file the detached helper swaps, recorded with the marker that describes it. */
	path: string;
	/** Safety copy taken before the swap, so a failed start can point back to it. */
	preRestoreBackup?: string | undefined;
	/** Absolute path of the safety copy: the revert runs before settings (and a custom backups dir) are readable. */
	preRestoreBackupPath?: string | undefined;
	/** Boot failed on the restored database: the next boot swaps the safety copy back before opening it. */
	revertRequested?: boolean | undefined;
	/** The safety copy was already swapped back; a later failure never reverts a second time. */
	reverted?: boolean | undefined;
	/** The safety copy failed its check and was never installed; a later failure never retries it. */
	revertFailed?: boolean | undefined;
	/** SHA-256 of the staged database the swap was meant to install; resolves a pending marker at boot. */
	restoredSha256?: string | undefined;
	/** Tag of the BETTER_AUTH_SECRET this restore was prepared with, so a lost secrets file is visible at boot. */
	secretFingerprint?: string | undefined;
	/** When this restore began, before validation and staging, for the last-restore duration. */
	startedAt?: string | undefined;
}

/** Marker facts consumed at boot, after a pending swap is resolved against the live file. */
export interface RestoreMarkerNotice {
	fileName: string;
	actorUserId: string;
	operationId: string;
	outcome: "completed" | "failed";
	preRestoreBackup: string | null;
	preRestoreBackupPath: string | null;
	/** The restored database would not boot and this boot already swapped the safety copy back. */
	reverted: boolean;
	/** The safety copy was corrupt and is never installed; no later boot retries the revert. */
	revertFailed?: boolean | undefined;
	/** The boot secret differs from the one the restore was prepared with: stored secrets cannot be decrypted. */
	fingerprintMismatch: boolean;
	/** When the restore began, before staging, when the marker recorded it. */
	startedAt: string | null;
	/** Time from the marker's `startedAt` to this boot's terminal report, when available. */
	durationMs: number | null;
}

const markerLogger = createLogger("DatabaseRestoreMarker");

export function restoreMarkerPath(rootDir: string): string {
	return join(rootDir, RESTORE_MARKER_FILE_NAME);
}

function isOptionalNonEmptyString(value: unknown): value is string | undefined {
	return value === undefined || isNonEmptyString(value);
}

function isRestoreMarker(value: unknown): value is RestoreMarker {
	return (
		isRecord(value) &&
		isNonEmptyString(value.fileName) &&
		isNonEmptyString(value.actorUserId) &&
		isNonEmptyString(value.operationId) &&
		(value.outcome === "pending" || value.outcome === "completed" || value.outcome === "failed") &&
		isNonEmptyString(value.path) &&
		isOptionalNonEmptyString(value.preRestoreBackup) &&
		isOptionalNonEmptyString(value.preRestoreBackupPath) &&
		(value.revertRequested === undefined || typeof value.revertRequested === "boolean") &&
		(value.reverted === undefined || typeof value.reverted === "boolean") &&
		(value.revertFailed === undefined || typeof value.revertFailed === "boolean") &&
		isOptionalNonEmptyString(value.restoredSha256) &&
		isOptionalNonEmptyString(value.secretFingerprint) &&
		isOptionalNonEmptyString(value.startedAt)
	);
}

async function liveDatabaseMatches(markerPath: string, expectedSha256: string): Promise<boolean> {
	if (!(isNonEmptyString(markerPath) && isNonEmptyString(expectedSha256))) return false;
	try {
		// The marker hash was taken from the staged snapshot before the swap; boot's
		// DatabaseFactory already switched the restored file to WAL, rewriting only
		// SQLite's header counters, so compare with those header fields normalized.
		const { sha256 } = await hashSqliteContentFile(markerPath);

		return sha256 === expectedSha256;
	} catch {
		return false;
	}
}

/**
 * Reads and removes the swap marker left by a previous process, resolves a marker that
 * died between the swap and its verdict against the live file, and publishes the terminal
 * frame. The audit entry is recorded separately, once the database is ready to accept it.
 */
export async function readRestoreMarker(rootDir: string, timeoutMs: number = FS_STAT_TIMEOUT_MS): Promise<RestoreMarkerNotice | null> {
	const markerPath = restoreMarkerPath(rootDir);
	const file = Bun.file(markerPath);
	// One deadline for the whole read-and-remove: the marker is swap telemetry,
	// so a storage read that never settles must not hold up boot (the database
	// itself already opened on this same storage before the marker is read).
	let parsed: unknown;
	try {
		const consumed = await withTimeout(
			(async (): Promise<{ present: true; parsed: unknown } | { present: false }> => {
				if (!(await file.exists())) return { present: false };

				let content: unknown;
				try {
					content = JSON.parse(await file.text());
				} catch {
					content = undefined;
				}
				await file.delete();

				return { present: true, parsed: content };
			})(),
			timeoutMs,
			`read restore marker ${markerPath}`,
		);
		if (!consumed.present) return null;
		parsed = consumed.parsed;
	} catch (error) {
		markerLogger.warn("Could not read the database restore marker; continuing boot", { error });

		return null;
	}

	if (!isRestoreMarker(parsed)) {
		markerLogger.warn("Ignoring an unreadable database restore marker");
		return null;
	}

	// The restore was prepared by a process holding the secret that sealed the restored
	// database's stored secrets. A different secret at boot means secrets.env was lost or
	// replaced, and every encrypted value in the restored database is unreadable.
	const fingerprintMismatch =
		parsed.secretFingerprint !== undefined && parsed.secretFingerprint !== secretFingerprint(env.BETTER_AUTH_SECRET);
	if (fingerprintMismatch) {
		markerLogger.error(
			"The database restore was prepared with a different BETTER_AUTH_SECRET; stored secrets in the restored database cannot be decrypted. Restore the original secrets.env from the backup.",
			{ fileName: parsed.fileName },
		);
	}

	let outcome: "completed" | "failed";
	const swapped = parsed.restoredSha256 !== undefined && (await liveDatabaseMatches(parsed.path, parsed.restoredSha256));
	if (parsed.outcome === "pending") {
		outcome = swapped ? "completed" : "failed";
	} else if (parsed.outcome === "failed" && swapped) {
		// The swap landed and a later step failed (sidecar cleanup, marker write):
		// the database that is running is the restored one, so report what happened.
		outcome = "completed";
	} else {
		outcome = parsed.outcome;
	}

	const failed = outcome !== "completed";
	markerLogger.info("Database restore marker consumed", {
		fileName: parsed.fileName,
		outcome,
		preRestoreBackup: parsed.preRestoreBackup ?? null,
		operationId: parsed.operationId,
	});
	publishMaintenanceProgress({
		operationId: parsed.operationId,
		action: "database-restore",
		stage: failed ? "restore.failed" : "restore.completed",
		completed: !failed,
		failed,
		message: `Restore from ${parsed.fileName} ${failed ? "failed" : "completed"}`,
	});

	const startedAt = parsed.startedAt ?? null;
	const startedAtMs = startedAt === null ? Number.NaN : Date.parse(startedAt);
	const durationMs = Number.isFinite(startedAtMs) ? Math.max(0, Date.now() - startedAtMs) : null;

	return {
		fileName: parsed.fileName,
		actorUserId: parsed.actorUserId,
		operationId: parsed.operationId,
		outcome,
		preRestoreBackup: parsed.preRestoreBackup ?? null,
		preRestoreBackupPath: parsed.preRestoreBackupPath ?? null,
		reverted: parsed.reverted === true,
		revertFailed: parsed.revertFailed === true,
		fingerprintMismatch,
		startedAt,
		durationMs,
	};
}

/**
 * Boot failed on the restored database: records a one-shot revert so the next boot
 * swaps the pre-restore safety copy back before anything opens the database. The
 * marker is rewritten (this boot already consumed it) with absolute paths only,
 * because the revert runs before settings - and a custom backups directory - are
 * readable. Returns whether the request was recorded.
 */
export async function requestRestoreRevert(input: { dbPath: string; notice: RestoreMarkerNotice; rootDir: string }): Promise<boolean> {
	const { notice } = input;
	// A revert already ran (or there is nothing to revert to): never revert twice.
	// A refused safety copy is terminal too: retrying it every boot would only re-check it.
	if (notice.reverted || notice.revertFailed === true || notice.preRestoreBackup === null || notice.preRestoreBackupPath === null)
		return false;

	const marker: RestoreMarker = {
		fileName: notice.fileName,
		actorUserId: notice.actorUserId,
		operationId: notice.operationId,
		outcome: "failed",
		path: input.dbPath,
		preRestoreBackup: notice.preRestoreBackup,
		preRestoreBackupPath: notice.preRestoreBackupPath,
		revertRequested: true,
		startedAt: notice.startedAt ?? undefined,
	};
	try {
		await writeFile(restoreMarkerPath(input.rootDir), `${JSON.stringify(marker)}\n`, { mode: 0o600 });

		return true;
	} catch (error) {
		markerLogger.error("Could not record the restore revert request", { error });

		return false;
	}
}

/**
 * Boot failed on the restored database: records the one-shot revert request and logs
 * what the next boot will do - or how to recover by hand when no revert is possible.
 */
export async function reportRestoreBootFailure(input: {
	dbFileName: string;
	error: unknown;
	notice: RestoreMarkerNotice;
	rootDir: string;
}): Promise<void> {
	const requested = await requestRestoreRevert({
		dbPath: join(input.rootDir, input.dbFileName),
		notice: input.notice,
		rootDir: input.rootDir,
	});
	const report = { restoredFrom: input.notice.fileName, preRestoreBackup: input.notice.preRestoreBackup, error: input.error };
	if (requested) {
		markerLogger.error("Database failed to start after a restore; the next boot will swap the pre-restore backup back", report);
	} else {
		markerLogger.error("Database failed to start after a restore; restore the pre-restore backup if needed", report);
	}
}

/** Records the boot audit entry for a consumed restore marker against the restored database. */
export function recordRestoreMarkerAudit(notice: RestoreMarkerNotice): void {
	recordAuditSafe(
		{
			action: "update",
			resourceType: "database_restore",
			resourceId: notice.fileName,
			after: { outcome: notice.outcome, operationId: notice.operationId },
			context: { actorUserId: notice.actorUserId },
		},
		markerLogger,
	);
}

/**
 * Reads and removes the swap marker left by a previous process. The terminal frame and
 * the audit entry are written here: the old process is already gone when the swap ends.
 */
export async function consumeRestoreMarker(rootDir: string, timeoutMs: number = FS_STAT_TIMEOUT_MS): Promise<void> {
	const notice = await readRestoreMarker(rootDir, timeoutMs);
	if (notice) recordRestoreMarkerAudit(notice);
}

/**
 * Removes restore staging files an interrupted restore left in the data folder: a full
 * database copy (secrets included) plus its remap journal. Safe only when no marker exists
 * for a swap that may still be pending.
 */
export async function sweepAbandonedRestoreFiles(rootDir: string, dbFileName: string): Promise<void> {
	const dbPath = join(rootDir, dbFileName);
	const candidates = [`${dbPath}.restore`, `${dbPath}.restore-journal`, `${dbPath}.restore-wal`, `${dbPath}.restore-shm`];
	for (const path of candidates) {
		const deleted = await deleteFile(path);
		if (deleted) markerLogger.info("Removed abandoned restore staging file", { filePath: path });
	}
}
