import { dirname, join } from "node:path";
import type { AdminDatabaseRestoreResponse } from "@reelvault/sdk/common";
import { serverConfig } from "@/config/server/server.config";
import { FS_STAT_TIMEOUT_MS } from "@/config/server/server.constants";
import { streamingManager } from "@/modules/streaming/runtime/streaming.manager";
import { databaseMaintenanceRepository } from "@/repositories/admin/database-maintenance.repository";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import { type RestartCoordinator, restartCoordinator as sharedRestartCoordinator, swapDatabase } from "@/system/restart-coordinator";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { withTimeout } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { deleteFile, fsyncFile, restrictToOwnerSync, statfsWithTimeout, writeFileAtomic } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { isNonEmptyString, isRecord } from "@/utils/types/type.utils";
import { hashBackupFile, hashSqliteContentFile } from "./backup-file-hash.utils";
import type { BackupManifestInspection } from "./backup-manifest.utils";
import { databaseBackupService } from "./database-backup.service";
import { databaseMaintenanceService } from "./database-maintenance.service";
import { publishMaintenanceProgress } from "./maintenance-progress.publisher";
import { type LibraryPathMapping, planPathRemap, validatePathRemap } from "./restore-path-remap.utils";

/** Restore result plus the additive manifest status that authorized the swap. */
export type AdminDatabaseRestoreWithManifest = AdminDatabaseRestoreResponse & { manifestStatus: "valid" | "legacy" };

export interface RestoreOptions {
	force?: boolean | undefined;
	/** Explicit old-root → new-root mapping, applied to the staged copy only. */
	pathRemap?: readonly LibraryPathMapping[] | undefined;
	/** Caller cancellation; checked only before the swap/restart is scheduled. */
	signal?: AbortSignal | undefined;
	/** Confirmation operation, used to label progress frames and the boot marker. */
	operationId?: string | undefined;
	actorUserId?: string | undefined;
	/** Called after all guards pass, immediately before the first staged write; consumes the caller's confirmation. */
	onValidated?: (() => void) | undefined;
}

/** Written before the detached swap: the restarted server reads it and reports the outcome. */
export const RESTORE_MARKER_FILE_NAME = "database-restore.marker.json";

export interface RestoreMarker {
	fileName: string;
	actorUserId: string;
	operationId: string;
	outcome: "pending" | "completed" | "failed";
	/** Database file the detached helper swaps, recorded with the marker that describes it. */
	path: string;
	/** Safety copy taken before the swap, so a failed start can point back to it. */
	preRestoreBackup?: string | undefined;
	/** SHA-256 of the staged database the swap was meant to install; resolves a pending marker at boot. */
	restoredSha256?: string | undefined;
}

/** Marker facts consumed at boot, after a pending swap is resolved against the live file. */
export interface RestoreMarkerNotice {
	fileName: string;
	actorUserId: string;
	operationId: string;
	outcome: "completed" | "failed";
	preRestoreBackup: string | null;
}

const markerLogger = createLogger("DatabaseRestoreMarker");

function restoreMarkerPath(rootDir: string): string {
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
		isOptionalNonEmptyString(value.restoredSha256)
	);
}

function reportProgress(operationId: string | undefined, stage: string): void {
	if (!operationId) return;

	publishMaintenanceProgress({ operationId, action: "database-restore", stage });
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

	let outcome: "completed" | "failed";
	if (parsed.outcome === "pending") {
		let restored = false;
		if (parsed.restoredSha256) restored = await liveDatabaseMatches(parsed.path, parsed.restoredSha256);
		outcome = restored ? "completed" : "failed";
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

	return {
		fileName: parsed.fileName,
		actorUserId: parsed.actorUserId,
		operationId: parsed.operationId,
		outcome,
		preRestoreBackup: parsed.preRestoreBackup ?? null,
	};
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

export interface RestorePreview {
	fileName: string;
	manifestStatus: "valid" | "legacy";
	backup: {
		fileName: string;
		sizeBytes: number;
		createdAt: string;
		serverVersion: string;
		schemaVersion: string | null;
		migrationTags: string[];
	};
	tables: Array<{ table: string; rows: number }>;
	migration: {
		direction: "upgrade" | "downgrade" | "same";
		backupApplied: number;
		liveApplied: number;
		liveTotal: number;
		pendingAfterRestore: number;
		backupTags: string[];
	};
	activeStreams: number;
	blockedByStreams: boolean;
	diskSpace: { requiredBytes: number; availableBytes: number; sufficient: boolean };
	pathRemap: {
		mappings: LibraryPathMapping[];
		rewrites: { libraryPaths: number; mediaFiles: number };
		unmappedRoots: string[];
	};
}

/** A preview plus the confirmation fingerprint bound to it, for one request's token issue and verification. */
export interface RestorePreviewWithFingerprint {
	preview: RestorePreview;
	fingerprint: string;
}

interface RestoreValidation {
	backup: { fileName: string; filePath: string; sizeBytes: number; createdAt: string };
	inspection: BackupManifestInspection;
	tableCounts: Array<{ table: string; rows: number }>;
	migration: RestorePreview["migration"];
	activeStreams: number;
	blockedByStreams: boolean;
	diskSpace: RestorePreview["diskSpace"];
	pathRemap: RestorePreview["pathRemap"];
}

/** One free-space reading's deadline: a dead mount must not wedge preview or freeze the event loop. */
const RESTORE_STATFS_TIMEOUT_MS = 2_000;

async function freeBytesAt(path: string): Promise<number> {
	const stats = await statfsWithTimeout(path, RESTORE_STATFS_TIMEOUT_MS);

	return stats.bavail * stats.bsize;
}

function migrationDirection(backupApplied: number, liveApplied: number): "upgrade" | "downgrade" | "same" {
	if (backupApplied < liveApplied) return "upgrade";
	if (backupApplied > liveApplied) return "downgrade";

	return "same";
}

function toPreview(validation: RestoreValidation): RestorePreview {
	const manifest = validation.inspection.manifest;

	return {
		fileName: validation.backup.fileName,
		manifestStatus: validation.inspection.status === "legacy" ? "legacy" : "valid",
		backup: {
			fileName: validation.backup.fileName,
			sizeBytes: validation.backup.sizeBytes,
			createdAt: validation.backup.createdAt,
			serverVersion: manifest?.serverVersion ?? "unknown",
			schemaVersion: manifest?.schemaVersion ?? validation.migration.backupTags.at(-1) ?? null,
			migrationTags: validation.migration.backupTags,
		},
		tables: validation.tableCounts,
		migration: validation.migration,
		activeStreams: validation.activeStreams,
		blockedByStreams: validation.blockedByStreams,
		diskSpace: validation.diskSpace,
		pathRemap: validation.pathRemap,
	};
}

/**
 * The state a preview described, so a confirmation token cannot outlive a change to the backup. Fixed property order.
 * `force` is deliberately not part of the fingerprint: forcing only bypasses the active-stream guard after the admin
 * has confirmed the same preview, and the blocked-stream retry resends the token issued for that preview.
 */
function restoreFingerprint(preview: RestorePreview, sha256: string): string {
	return JSON.stringify({
		fileName: preview.fileName,
		sha256,
		sizeBytes: preview.backup.sizeBytes,
		migrationTags: preview.backup.migrationTags,
		manifestStatus: preview.manifestStatus,
		pathRemap: preview.pathRemap.mappings,
	});
}

/**
 * Checks the staged copy after the write against the manifest (or the source bytes for a
 * legacy backup): a truncated or bit-flipped copy must never replace the live database.
 */
async function verifyStagedCopy(validation: RestoreValidation, stagedPath: string): Promise<void> {
	const staged = await hashBackupFile(stagedPath);
	const manifestSha256 = validation.inspection.status === "valid" ? validation.inspection.manifest?.sha256 : undefined;
	if (manifestSha256 === undefined) {
		const source = await hashBackupFile(validation.backup.filePath);
		if (staged.sizeBytes !== source.sizeBytes || staged.sha256 !== source.sha256) throw stagedIntegrityError(validation.backup.fileName);
	} else if (staged.sizeBytes !== validation.backup.sizeBytes || staged.sha256 !== manifestSha256) {
		throw stagedIntegrityError(validation.backup.fileName);
	}
}

function stagedIntegrityError(fileName: string): DomainError {
	return new DomainError("validation", "Staged restore copy failed its integrity check", {
		code: "database.backup_invalid",
		params: { fileName },
	});
}

/**
 * Restore replaces the live SQLite file, so it always goes through a server
 * restart: the restart coordinator waits for this process to exit, swaps the
 * database (removing WAL/SHM sidecars) and relaunches via the platform restart path.
 *
 * `preview` runs the same validation without staging, backing up or restarting.
 * The real restore first copies the chosen backup out of the rotation, backs up
 * the current database and refuses while streams play, unless the caller forces it.
 */
export class DatabaseRestoreService {
	readonly serviceName = "DatabaseRestoreService";
	readonly logger = createLogger("DatabaseRestoreService");

	private readonly countActiveStreams: () => number;
	private readonly getFreeBytes: (path: string) => Promise<number>;
	private readonly freeBytesTimeoutMs: number;
	private readonly restartCoordinator: RestartCoordinator;

	constructor(
		countActiveStreams: () => number = () => streamingManager.getAllActiveSessions().length,
		getFreeBytes: (path: string) => Promise<number> = freeBytesAt,
		freeBytesTimeoutMs: number = RESTORE_STATFS_TIMEOUT_MS,
		restartCoordinator: RestartCoordinator = sharedRestartCoordinator,
	) {
		this.countActiveStreams = countActiveStreams;
		this.getFreeBytes = getFreeBytes;
		this.freeBytesTimeoutMs = freeBytesTimeoutMs;
		this.restartCoordinator = restartCoordinator;
	}

	/** Read-only report of what a restore would do; the live database is never opened for writing. */
	async preview(fileName: string, rootDir: string, dbFileName: string, options: RestoreOptions = {}): Promise<RestorePreview> {
		return await runSafely(this, "preview", async () => {
			const validation = await this.validate(fileName, join(rootDir, dbFileName), options);

			return toPreview(validation);
		});
	}

	/**
	 * The preview plus its confirmation fingerprint from the same validation, for one request.
	 * A valid manifest's inspection already hashed the bytes and matched the sidecar, so its
	 * digest is the fingerprint; a legacy backup has no manifest to reuse and is hashed here, once.
	 * Nothing is reused across requests: a confirm request previews again (a backup changed
	 * between requests mismatches its token) and `restore` re-validates before the swap.
	 * Bytes swapped to another valid backup after this validation are not re-inspected for the
	 * fingerprint — the accepted round-49 #2 window (owner-only backups dir; the swap verifies).
	 */
	async previewWithFingerprint(
		fileName: string,
		rootDir: string,
		dbFileName: string,
		options: RestoreOptions = {},
	): Promise<RestorePreviewWithFingerprint> {
		return await runSafely(this, "preview", async () => {
			const validation = await this.validate(fileName, join(rootDir, dbFileName), options);
			const preview = toPreview(validation);
			const manifestSha256 = validation.inspection.status === "valid" ? validation.inspection.manifest?.sha256 : undefined;
			const sha256 = manifestSha256 ?? (await hashBackupFile(validation.backup.filePath)).sha256;

			return { preview, fingerprint: restoreFingerprint(preview, sha256) };
		});
	}

	async restore(
		fileName: string,
		rootDir: string,
		dbFileName: string,
		cwd: string,
		options: RestoreOptions = {},
	): Promise<AdminDatabaseRestoreWithManifest> {
		const { signal, operationId, actorUserId, onValidated } = options;
		let swapScheduled = false;
		return await runSafely(this, "restore", async () => {
			try {
				throwIfAborted(signal);
				const dbPath = join(rootDir, dbFileName);
				const validation = await this.validate(fileName, dbPath, { ...options, enforceGuards: true });
				reportProgress(operationId, "restore.validated");
				throwIfAborted(signal);
				if (!validation.diskSpace.sufficient) {
					throw new DomainError("conflict", "Not enough disk space to stage a restore", {
						code: "database.restore_insufficient_disk_space",
						params: validation.diskSpace,
					});
				}
				// Guards passed: consume the caller's single-use confirmation here, atomically, before
				// the first staged write or restart. A guard refusal above leaves the token valid; a
				// concurrent or expired confirmation is refused here before any side effect.
				onValidated?.();
				throwIfAborted(signal);

				const stagedPath = `${dbPath}.restore`;
				reportProgress(operationId, "restore.staging");
				await Bun.write(stagedPath, Bun.file(validation.backup.filePath));
				restrictToOwnerSync(stagedPath);
				let restoredSha256: string;
				let preRestore: { fileName: string };
				try {
					await verifyStagedCopy(validation, stagedPath);
					throwIfAborted(signal);
					if (validation.pathRemap.mappings.length > 0) {
						reportProgress(operationId, "restore.remapping");
						const rewritten = databaseMaintenanceRepository.applyPathRemaps(stagedPath, validation.pathRemap.mappings);
						this.logger.info("Remapped library paths in the staged restore", rewritten);
					}
					await fsyncFile(stagedPath);
					restoredSha256 = (await hashSqliteContentFile(stagedPath)).sha256;
					throwIfAborted(signal);
					reportProgress(operationId, "restore.safety_backup");
					databaseBackupService.protectBackupFiles([validation.backup.fileName]);
					preRestore = await databaseBackupService.createBackup({ protectedFileNames: [validation.backup.fileName] });
					databaseBackupService.protectBackupFiles([preRestore.fileName]);
				} catch (error) {
					await Promise.all([deleteFile(stagedPath), deleteFile(`${stagedPath}-journal`)]);
					throw error;
				}

				// The detached helper can no longer report through this process, so it leaves
				// a marker in the data directory for the restarted server to read.
				const marker: RestoreMarker = {
					fileName: validation.backup.fileName,
					actorUserId: actorUserId ?? "",
					operationId: operationId ?? "",
					outcome: "pending",
					path: dbPath,
					preRestoreBackup: preRestore.fileName,
					restoredSha256,
				};
				const markerPath = restoreMarkerPath(rootDir);
				// The marker names the account, operation and database path; beside the staged copy it is owner-only.
				await writeFileAtomic(markerPath, `${JSON.stringify(marker)}\n`, { durable: true, chmod: 0o600 });
				const completedMarker = `${JSON.stringify({ ...marker, outcome: "completed" })}\n`;
				const failedMarker = `${JSON.stringify({ ...marker, outcome: "failed" })}\n`;

				// The swap is now inevitable: no cancellation checks past this point.
				// The shared restart coordinator waits for this process to exit, swaps
				// the staged database in (same-directory rename first, cp fallback),
				// writes the marker and relaunches through the platform restart path.
				databaseMaintenanceService.invalidateIntegrityCache();
				reportProgress(operationId, "restore.swap_scheduled");
				swapScheduled = true;
				this.restartCoordinator.scheduleRestart({
					launchDir: cwd,
					afterExit: [swapDatabase(stagedPath, dbPath)],
					marker: { path: markerPath, completedContent: completedMarker, failedContent: failedMarker },
				});

				this.logger.warn("Database restore scheduled — the server will restart", {
					from: validation.backup.filePath,
					to: dbPath,
					preRestoreBackup: preRestore.fileName,
				});
				reportProgress(operationId, "restore.restarting");

				return {
					success: true,
					restarting: true,
					restoredFrom: validation.backup.fileName,
					preRestoreBackup: preRestore.fileName,
					manifestStatus: validation.inspection.status === "legacy" ? "legacy" : "valid",
				};
			} catch (error) {
				if (!swapScheduled) reportProgress(operationId, "restore.failed");
				throw error;
			}
		});
	}

	/** The one validation path shared by preview and restore; only restore enforces the blocking guards. */
	private async validate(
		fileName: string,
		dbPath: string,
		options: RestoreOptions & { enforceGuards?: boolean | undefined },
	): Promise<RestoreValidation> {
		// One confined lookup with its one full inspection, instead of the admin
		// listing (which hashes every retained backup on a cold status cache)
		// followed by a second inspection of the chosen file.
		let located: Awaited<ReturnType<typeof databaseBackupService.findBackupFile>>;
		try {
			located = await databaseBackupService.findBackupFile(fileName);
		} catch (error) {
			if (error instanceof DomainError && (error.code === "admin.backup_not_found" || error.code === "admin.invalid_backup_name")) {
				throw new DomainError("not_found", "Database backup not found", { code: "database.backup_not_found", cause: error });
			}

			throw error;
		}
		const backup = { fileName: located.fileName, filePath: located.path, sizeBytes: located.sizeBytes, createdAt: located.createdAt };
		const inspection = located.inspection;

		const activeStreams = this.countActiveStreams();
		const blockedByStreams = activeStreams > 0 && options.force !== true;
		if (options.enforceGuards === true && blockedByStreams) {
			throw new DomainError("conflict", "Restore is blocked while streams are active", {
				code: "database.restore_blocked_active_streams",
				params: { activeStreams },
			});
		}

		// The manifest is checked before any file is staged or swapped. Checksum, size and migration tags
		// must all describe the backup as it exists now; a legacy backup falls back to SQLite's check.
		if (inspection.status === "invalid") {
			throw new DomainError("validation", "Backup manifest does not match the backup file", {
				code: "database.restore_invalid_manifest",
				params: { fileName, reason: inspection.reason ?? "malformed_manifest" },
			});
		}
		if (inspection.status === "legacy") {
			if (!(await databaseMaintenanceRepository.verifyBackupFile(backup.filePath))) {
				throw new DomainError("validation", "Legacy backup failed the SQLite quick check", {
					code: "database.backup_invalid",
					params: { fileName },
				});
			}
			this.logger.warn("Inspecting a legacy backup without a manifest", { fileName });
		}

		const contents = databaseMaintenanceRepository.inspectBackupContents(backup.filePath);
		if (!contents) {
			throw new DomainError("validation", "Backup could not be read", { code: "database.backup_invalid", params: { fileName } });
		}
		const backupTags = contents.migrationTags;
		if (inspection.status === "valid" && (inspection.manifest?.migrationTags.join("\0") ?? "") !== backupTags.join("\0")) {
			throw new DomainError("validation", "Backup manifest does not match the backup's migration tags", {
				code: "database.restore_invalid_manifest",
				params: { fileName, reason: "migration_tags_mismatch" },
			});
		}

		const { tags: knownTags, applied: liveApplied } = databaseMaintenanceRepository.getMigrationStatus();
		const known = new Set(knownTags);
		const unknownTags = backupTags.filter((tag) => !known.has(tag));
		if (unknownTags.length > 0) {
			throw new DomainError("validation", "Backup schema is newer than this server", {
				code: "database.restore_newer_schema",
				params: { unknownTags: unknownTags.join(", "), unknownTagCount: unknownTags.length },
			});
		}

		const mappings = validatePathRemap(options.pathRemap ?? []);
		const plan = planPathRemap(contents.libraryRoots, mappings);
		const requiredBytes = backup.sizeBytes * 2;
		// Bounded here as well as in the default reader, so an injected reader
		// that never settles cannot wedge the preview (mirrors the other statfs seams).
		const [dbFreeBytes, backupsFreeBytes] = await Promise.all([
			withTimeout(this.getFreeBytes(dirname(dbPath)), this.freeBytesTimeoutMs, `statfs ${dirname(dbPath)}`),
			withTimeout(this.getFreeBytes(serverConfig.paths.backups), this.freeBytesTimeoutMs, `statfs ${serverConfig.paths.backups}`),
		]);
		const availableBytes = Math.min(dbFreeBytes, backupsFreeBytes);

		return {
			backup,
			inspection,
			tableCounts: contents.tableCounts,
			migration: {
				direction: migrationDirection(backupTags.length, liveApplied),
				backupApplied: backupTags.length,
				liveApplied,
				liveTotal: knownTags.length,
				pendingAfterRestore: Math.max(0, knownTags.length - backupTags.length),
				backupTags,
			},
			activeStreams,
			blockedByStreams,
			diskSpace: { requiredBytes, availableBytes, sufficient: availableBytes >= requiredBytes },
			pathRemap: { ...plan, rewrites: databaseMaintenanceRepository.countPathRemaps(backup.filePath, mappings) },
		};
	}
}

export const databaseRestoreService = new DatabaseRestoreService();
