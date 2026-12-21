import { rename } from "node:fs/promises";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { systemSettingsStore } from "@/config/system-settings.store";
import { databaseMaintenanceRepository } from "@/repositories/admin/database-maintenance.repository";
import { updateHistoryRepository } from "@/repositories/updates/update-history.repository";
import {
	adminFailureNotificationService,
	type BackupVerificationFailure,
} from "@/services/admin/dashboard/admin-failure-notification.service";
import { backupTargetsService } from "@/services/admin/database/backup-targets/backup-targets.service";
import { resolveConfinedPath } from "@/services/admin/filesystem/admin-files.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { DomainError, isMissingFile } from "@/utils/errors/domain.errors";
import { createDirectory, type DirectoryEntry, readDirectoryEntries } from "@/utils/filesystem/directory.utils";
import { deleteFile, fileExists, isRegularFile, restrictToOwnerSync, statWithTimeout } from "@/utils/filesystem/file.utils";
import { resolveConfinedRealPath } from "@/utils/filesystem/path.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import {
	type AdminBackupWithManifest,
	AUTOMATED_BACKUP_FILE_PATTERN,
	type BackupManifest,
	type BackupManifestInspection,
	backupManifestPath,
	type BackupManifestStatus,
	cachedBackupManifestInspection,
	forgetBackupManifestInspection,
	inspectBackupManifest,
	readBackupManifestSummary,
	rememberBackupManifestInspection,
	verifyWrittenBackupManifest,
	writeBackupManifest,
} from "./backup-manifest.utils";
import { streamMultipartFileToPath } from "./backup-upload.parser";

/** The first 16 bytes of every SQLite 3 database file. */
const SQLITE_HEADER = new TextEncoder().encode("SQLite format 3\0");

/**
 * Upload staging lives for seconds (the received file is already in memory), and an SFTP verification download is
 * bounded by its proportional transfer timeout; anything far older than a day was abandoned by a dead process.
 */
const ABANDONED_STAGING_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const UPLOAD_STAGING_PREFIX = ".upload-";
const SFTP_VERIFICATION_PREFIX = ".rv-sftp-";
/** A backup manifest is written atomically beside its backup, so its temp is `<backup>.sqlite.manifest.json.<uuid>.tmp`. */
const MANIFEST_STAGING_INFIX = ".sqlite.manifest.json.";
const STAGING_SUFFIX = ".tmp";

/** Who asked for a backup: only `automated` copies share the rotation pool. */
export type DatabaseBackupKind = "automated" | "manual" | "pre_update" | "pre_restore";

/** Backup file names keep their own format (`2026-11-19_11-37-00-000`); existing automated backups are named this way. */
function backupTimestamp(now: Date): string {
	return now
		.toISOString()
		.replaceAll(/[T:.]/g, (ch) => (ch === "T" ? "_" : "-"))
		.replace("Z", "");
}

function backupFileName(now: Date, kind: DatabaseBackupKind): string {
	const stamp = backupTimestamp(now);
	if (kind === "automated") return `reelvault_backup_${stamp}.sqlite`;

	return `reelvault_backup_${kind}_${stamp}.sqlite`;
}

/** In-memory heartbeat: the worker's own view of its latest run, kept cheap enough for every metrics scrape. */
export interface BackupWorkerHeartbeat {
	lastRunAt: string | null;
	lastSuccessAt: string | null;
	lastFailureAt: string | null;
}

class DatabaseBackupService {
	readonly serviceName = "DatabaseBackupService";
	readonly logger = createLogger("DatabaseBackupService");

	private heartbeat: BackupWorkerHeartbeat = { lastRunAt: null, lastSuccessAt: null, lastFailureAt: null };
	/** Serializes backup runs: two concurrent `VACUUM INTO` children would hammer the disk and race one retention pass. */
	private backupBusy = false;
	private readonly backupWaiters: Array<() => void> = [];
	/** Restore source and pre-restore backups stay out of rotation (including upload-triggered rotation) until restart. */
	private readonly protectedRestoreFiles = new Set<string>();

	/** Last run and last verified success, as observed by this process. */
	getHeartbeat(): BackupWorkerHeartbeat {
		return { ...this.heartbeat };
	}

	/** Seeds the in-memory heartbeat from the newest verified backup on disk after a restart. */
	async seedHeartbeatFromDisk(): Promise<void> {
		await runSafely(this, "seedHeartbeatFromDisk", async () => {
			const newest = await this.getLatestVerifiedBackupSummary();
			if (!newest) return;

			this.heartbeat = { lastRunAt: newest.createdAt, lastSuccessAt: newest.createdAt, lastFailureAt: null };
		});
	}

	private async acquireBackupTurn(): Promise<void> {
		if (!this.backupBusy) {
			this.backupBusy = true;

			return;
		}
		await new Promise<void>((resolve) => {
			this.backupWaiters.push(resolve);
		});
	}

	private releaseBackupTurn(): void {
		const next = this.backupWaiters.shift();
		if (next) next();
		else this.backupBusy = false;
	}

	/** Marks backups that rotation must not delete while this process is restoring from them. */
	protectBackupFiles(fileNames: readonly string[]): void {
		for (const fileName of fileNames) this.protectedRestoreFiles.add(fileName);
	}

	async createBackup(
		options: { protectedFileNames?: readonly string[]; kind?: DatabaseBackupKind } = {},
	): Promise<AdminBackupWithManifest> {
		await this.acquireBackupTurn();
		try {
			return await this.createBackupLocked(options);
		} finally {
			this.releaseBackupTurn();
		}
	}

	private async createBackupLocked(options: {
		protectedFileNames?: readonly string[];
		kind?: DatabaseBackupKind;
	}): Promise<AdminBackupWithManifest> {
		return await runSafely(this, "createBackup", async () => {
			await createDirectory(serverConfig.paths.backups);
			restrictToOwnerSync(serverConfig.paths.backups, "directory");

			const now = new Date();
			this.heartbeat = { ...this.heartbeat, lastRunAt: now.toISOString() };
			const fileName = backupFileName(now, options.kind ?? "automated");
			const filePath = join(serverConfig.paths.backups, fileName);

			this.logger.info("Starting SQLite database backup", { targetPath: filePath });
			let manifest: BackupManifest;
			try {
				await databaseMaintenanceRepository.backup(filePath);
				// A backup is a full copy of the database, secrets included.
				restrictToOwnerSync(filePath);
				manifest = await writeBackupManifest(filePath, { createdAt: now.toISOString() });
			} catch (error) {
				await Promise.all([deleteFile(filePath), deleteFile(`${filePath}-journal`), deleteFile(backupManifestPath(filePath))]);
				throw error;
			}

			const backup: AdminBackupWithManifest = {
				fileName,
				filePath,
				sizeBytes: manifest.sizeBytes,
				createdAt: manifest.createdAt,
				manifestStatus: "valid",
			};

			// A backup counts only once SQLite reads it cleanly and the sidecar on disk is still the manifest just written.
			await this.verifyBackup(filePath, fileName, manifest);

			this.logger.info("Database backup created successfully", { fileName, sizeBytes: manifest.sizeBytes });

			// Rotate old backups, never deleting the backup a restore is about to use.
			await this.rotateBackups(options.protectedFileNames ?? []);

			this.heartbeat = { lastRunAt: now.toISOString(), lastSuccessAt: new Date().toISOString(), lastFailureAt: null };
			adminFailureNotificationService.clearBackupAlerts();

			// Offsite targets are best-effort: a remote failure is reported per target
			// and never rolls back the verified local backup.
			await backupTargetsService.replicate(backup);

			return backup;
		});
	}

	private async verifyBackup(filePath: string, fileName: string, manifest: BackupManifest): Promise<void> {
		const [quickCheckOk, inspection] = await Promise.all([
			databaseMaintenanceRepository.verifyBackupFile(filePath),
			verifyWrittenBackupManifest(filePath, manifest),
		]);
		if (quickCheckOk && inspection.status === "valid") {
			await rememberBackupManifestInspection(filePath, inspection);

			return;
		}

		const failure: BackupVerificationFailure = quickCheckOk ? "manifest" : "quick_check";
		const reason = quickCheckOk ? (inspection.reason ?? "invalid_manifest") : "quick_check";
		this.heartbeat = { ...this.heartbeat, lastFailureAt: new Date().toISOString() };
		adminFailureNotificationService.notifyBackupVerificationFailed(failure, reason, fileName);
		await Promise.all([deleteFile(filePath), deleteFile(`${filePath}-journal`), deleteFile(backupManifestPath(filePath))]);

		throw new DomainError("internal", "Database backup failed verification", {
			code: "backup.verification_failed",
			params: { fileName, failure },
		});
	}

	async listBackups(): Promise<AdminBackupWithManifest[]> {
		return await runSafely(this, "listBackups", async () => {
			// awaits: sequential — the backups directory exists before it is read
			await createDirectory(serverConfig.paths.backups);
			const entries = await readDirectoryEntries(serverConfig.paths.backups);
			const sqliteEntries = entries.filter((entry) => entry.isFile && entry.name.endsWith(".sqlite"));
			const backups = await mapConcurrent(sqliteEntries, systemResourcesService.getIoConcurrency(), async (entry) => {
				const fullPath = join(serverConfig.paths.backups, entry.name);
				// A retention sweep can delete a backup between readdir and stat; that file is just gone.
				// The status lookup stats the file again, so it sits inside the same guard.
				let stats: Awaited<ReturnType<typeof statWithTimeout>>;
				let inspection: BackupManifestInspection;
				try {
					// awaits: sequential — the manifest is inspected only for files that are known to exist
					stats = await statWithTimeout(fullPath);
					inspection = await readBackupManifestSummary(fullPath);
				} catch (error) {
					if (isMissingFile(error)) return null;

					throw error;
				}

				const createdAt = inspection.status === "valid" && inspection.manifest ? inspection.manifest.createdAt : stats.mtime.toISOString();
				const createdAtMs = Date.parse(createdAt);
				return {
					fileName: entry.name,
					filePath: fullPath,
					sizeBytes: stats.size,
					createdAt,
					sortMs: Number.isFinite(createdAtMs) ? createdAtMs : stats.mtimeMs,
					manifestStatus: inspection.status,
				};
			});

			return backups
				.filter((backup) => backup !== null)
				.toSorted((a, b) => b.sortMs - a.sortMs)
				.map(({ sortMs: _sortMs, ...backup }) => backup);
		});
	}

	/**
	 * Latest backup for metrics: one stat and a manifest read, no checksum pass over
	 * every retained file. Admin listings use the same cheap summary; downloads and
	 * restores still verify the checksum in full.
	 */
	async getLatestBackupSummary(): Promise<{ createdAt: string; status: BackupManifestStatus } | null> {
		// awaits: sequential — the backups directory exists before it is read
		await createDirectory(serverConfig.paths.backups);
		const entries = await readDirectoryEntries(serverConfig.paths.backups);
		const sqliteEntries = entries.filter((entry) => entry.isFile && entry.name.endsWith(".sqlite"));
		const ioConcurrency = systemResourcesService.getIoConcurrency();
		let latest: { path: string; mtimeMs: number } | undefined;
		// Stats run in bounded waves; a wave's failures replay in entry order before
		// the next wave starts, so the caller sees the same first-by-entry error the
		// sequential loop threw, without statting past the failing wave.
		for (let start = 0; start < sqliteEntries.length; start += ioConcurrency) {
			const wave = sqliteEntries.slice(start, start + ioConcurrency);
			const probed = await mapConcurrent(wave, ioConcurrency, async (entry) => {
				const path = join(serverConfig.paths.backups, entry.name);
				try {
					const stats = await statWithTimeout(path);

					return { path, mtimeMs: stats.mtimeMs };
				} catch (error) {
					// A retention sweep can delete a backup between readdir and stat; that file is just gone.
					if (isMissingFile(error)) return null;

					return { error };
				}
			});

			for (const result of probed) {
				if (result === null) continue;
				if ("error" in result) throw result.error;
				if (!latest || result.mtimeMs > latest.mtimeMs) latest = result;
			}
		}
		if (!latest) return null;

		const inspection = await readBackupManifestSummary(latest.path);
		const createdAt =
			inspection.status === "valid" && inspection.manifest ? inspection.manifest.createdAt : new Date(latest.mtimeMs).toISOString();

		return { createdAt, status: inspection.status };
	}

	/**
	 * Newest verified backup by manifest timestamp. Full cached verification (checksum and
	 * migration tags) runs newest-first, so a same-size corrupted copy is skipped and an
	 * unchanged file is not hashed again within the cache window. Admin status reports its age.
	 */
	async getLatestVerifiedBackupSummary(): Promise<{ createdAt: string } | null> {
		// awaits: sequential — the backups directory exists before it is read
		await createDirectory(serverConfig.paths.backups);
		const entries = await readDirectoryEntries(serverConfig.paths.backups);
		const sqliteEntries = entries.filter((entry) => entry.isFile && entry.name.endsWith(".sqlite"));
		const summaries = await mapConcurrent(sqliteEntries, systemResourcesService.getIoConcurrency(), async (entry) => {
			const path = join(serverConfig.paths.backups, entry.name);
			try {
				const inspection = await readBackupManifestSummary(path);
				if (inspection.status === "valid" && inspection.manifest) {
					const createdAtMs = Date.parse(inspection.manifest.createdAt);
					if (Number.isFinite(createdAtMs)) return { path, createdAt: inspection.manifest.createdAt, createdAtMs };
				}
			} catch (error) {
				if (!isMissingFile(error)) {
					this.logger.warn("Could not read backup manifest summary for status", { path, error });
				}
			}

			return null;
		});
		const candidates = summaries.filter((candidate) => candidate !== null).toSorted((left, right) => right.createdAtMs - left.createdAtMs);
		for (const candidate of candidates) {
			try {
				const inspection = await cachedBackupManifestInspection(candidate.path);
				if (inspection.status === "valid" && inspection.manifest) return { createdAt: inspection.manifest.createdAt };
			} catch (error) {
				if (!isMissingFile(error)) {
					this.logger.warn("Could not verify backup for status", { path: candidate.path, error });
				}
			}
		}

		return null;
	}

	/**
	 * Stores an uploaded SQLite backup after checking that it is a ReelVault database SQLite reads without errors. Refused
	 * unless uploads are turned on. The file is staged under a dot name, so listings and rotation never see it before it passes.
	 */
	async uploadBackup(upload: File): Promise<AdminBackupWithManifest> {
		return await this.uploadBackupStaged(async (stagingPath) => {
			await Bun.write(stagingPath, upload);
		});
	}

	/** Streams a multipart `file` upload directly into the staging file instead of buffering the body in memory. */
	async uploadBackupStream(request: Request): Promise<AdminBackupWithManifest> {
		const maxBytes = systemSettingsStore.get("system.database.backupUploadMaxBytes");

		return await this.uploadBackupStaged(async (stagingPath) => {
			await streamMultipartFileToPath(request, stagingPath, maxBytes);
		});
	}

	private async uploadBackupStaged(stage: (stagingPath: string) => Promise<void>): Promise<AdminBackupWithManifest> {
		return await runSafely(this, "uploadBackup", async () => {
			if (!systemSettingsStore.get("system.database.backupUploadEnabled")) {
				throw new DomainError("forbidden", "Backup upload is turned off", { code: "database.backup_upload_disabled" });
			}

			await this.acquireBackupTurn();
			try {
				await createDirectory(serverConfig.paths.backups);
				restrictToOwnerSync(serverConfig.paths.backups, "directory");
				const stagingPath = join(serverConfig.paths.backups, `.upload-${crypto.randomUUID()}.tmp`);
				try {
					await stage(stagingPath);
					restrictToOwnerSync(stagingPath);
					const header = new Uint8Array(await Bun.file(stagingPath).slice(0, SQLITE_HEADER.length).arrayBuffer());
					if (header.length !== SQLITE_HEADER.length || !header.every((byte, index) => byte === SQLITE_HEADER[index])) {
						throw new DomainError("validation", "Uploaded file is not a SQLite database", { code: "database.backup_invalid" });
					}
					if (!(await databaseMaintenanceRepository.verifyBackupFile(stagingPath))) {
						throw new DomainError("validation", "Uploaded database failed the SQLite check", { code: "database.backup_invalid" });
					}

					const now = new Date();
					const fileName = `reelvault_backup_upload_${backupTimestamp(now)}.sqlite`;
					const filePath = join(serverConfig.paths.backups, fileName);
					await rename(stagingPath, filePath);
					restrictToOwnerSync(filePath);
					// An upload may come from another server version: describe its own schema tags, not this server's.
					// Its stored secrets were sealed by the uploading server's secret, so no fingerprint is recorded.
					const migrationTags = databaseMaintenanceRepository.getBackupMigrationTags(filePath) ?? [];
					let manifest: BackupManifest;
					try {
						manifest = await writeBackupManifest(filePath, {
							createdAt: now.toISOString(),
							migrationTags,
							includeSecretFingerprint: false,
						});
					} catch (error) {
						await Promise.all([deleteFile(filePath), deleteFile(backupManifestPath(filePath))]);
						throw error;
					}
					this.logger.info("Database backup uploaded", { fileName, sizeBytes: manifest.sizeBytes });
					await this.rotateBackups();

					return {
						fileName,
						filePath,
						sizeBytes: manifest.sizeBytes,
						createdAt: manifest.createdAt,
						manifestStatus: "valid",
					};
				} catch (error) {
					await Promise.all([deleteFile(stagingPath), deleteFile(`${stagingPath}-journal`), deleteFile(backupManifestPath(stagingPath))]);
					throw error;
				}
			} finally {
				this.releaseBackupTurn();
			}
		});
	}

	/**
	 * The backup file behind a download link, with its one full manifest
	 * inspection. Names and symlinks that could leave the backups folder are refused.
	 */
	async findBackupFile(fileName: string): Promise<{
		fileName: string;
		path: string;
		sizeBytes: number;
		createdAt: string;
		manifestStatus: BackupManifestStatus;
		inspection: BackupManifestInspection;
	}> {
		return await runSafely(this, "findBackupFile", async () => {
			const fullPath = resolveBackupPath(fileName, { requireSqliteSuffix: true });
			const real = await resolveConfinedRealPath(fullPath, [serverConfig.paths.backups]);
			if (real.status === "escaped") {
				throw new DomainError("validation", "Invalid backup file name", { code: "admin.invalid_backup_name" });
			}
			if (real.status === "missing" || !(await isRegularFile(real.path))) {
				throw new DomainError("not_found", "Backup not found", { code: "admin.backup_not_found", params: { fileName } });
			}

			// awaits: sequential — the status is inspected only after the path is confined and the file is verified
			const stats = await statWithTimeout(real.path);
			const inspection = await inspectBackupManifest(real.path);

			return {
				fileName,
				path: real.path,
				sizeBytes: stats.size,
				createdAt: stats.mtime.toISOString(),
				manifestStatus: inspection.status,
				inspection,
			};
		});
	}

	async deleteBackup(fileName: string): Promise<boolean> {
		return await runSafely(this, "deleteBackup", async () => {
			const fullPath = resolveBackupPath(fileName, { requireSqliteSuffix: false });
			const real = await resolveConfinedRealPath(fullPath, [serverConfig.paths.backups]);
			if (real.status === "escaped") {
				throw new DomainError("validation", "Invalid backup file name", { code: "admin.invalid_backup_name" });
			}
			if (real.status === "missing") return false;

			const deleted = await deleteFile(real.path);
			if (deleted) {
				await deleteFile(backupManifestPath(real.path));
				forgetBackupManifestInspection(real.path);
			}

			return deleted;
		});
	}

	/**
	 * Removes staging files a dead process left behind: abandoned backup uploads, the SFTP verification
	 * downloads (each a full database copy) an interrupted replication left in this folder, and the temp
	 * copies of backup manifests an interrupted manifest write left beside its backup. Best-effort: a
	 * staging file that cannot be statted or removed is logged and skipped, and a fresh one (a live upload,
	 * transfer or manifest write) is never touched.
	 */
	private async sweepAbandonedStaging(entries: readonly DirectoryEntry[]): Promise<void> {
		const stagingEntries = entries.filter(
			(entry) =>
				entry.isFile &&
				(entry.name.startsWith(UPLOAD_STAGING_PREFIX) ||
					entry.name.startsWith(SFTP_VERIFICATION_PREFIX) ||
					entry.name.includes(MANIFEST_STAGING_INFIX)) &&
				entry.name.endsWith(STAGING_SUFFIX),
		);
		if (stagingEntries.length === 0) return;

		try {
			await mapConcurrent(stagingEntries, systemResourcesService.getIoConcurrency(), async (entry) => {
				const path = join(serverConfig.paths.backups, entry.name);
				try {
					const stats = await statWithTimeout(path);
					if (Date.now() - stats.mtimeMs <= ABANDONED_STAGING_MAX_AGE_MS) return;

					const deleted = await deleteFile(path);
					if (deleted) {
						this.logger.info("Removed abandoned backup staging file", { fileName: entry.name });
					} else {
						this.logger.warn("Could not remove abandoned backup staging file", { fileName: entry.name });
					}
				} catch (error) {
					if (isMissingFile(error)) return;

					this.logger.warn("Failed to sweep abandoned backup staging file", { fileName: entry.name, error });
				}
			});
		} catch (error) {
			this.logger.warn("Failed to sweep abandoned backup staging files", { error });
		}
	}

	/** Backup files by age without touching their contents; a file removed mid-listing is skipped. */
	private async listBackupFilesNewestFirst(): Promise<Array<{ fileName: string }>> {
		// awaits: sequential — the backups directory exists before it is read
		await createDirectory(serverConfig.paths.backups);
		const entries = await readDirectoryEntries(serverConfig.paths.backups);
		await this.sweepAbandonedStaging(entries);
		const sqliteEntries = entries.filter((entry) => entry.isFile && entry.name.endsWith(".sqlite"));
		const files = await mapConcurrent(sqliteEntries, systemResourcesService.getIoConcurrency(), async (entry) => {
			try {
				const stats = await statWithTimeout(join(serverConfig.paths.backups, entry.name));

				return { fileName: entry.name, mtimeMs: stats.mtimeMs };
			} catch (error) {
				if (isMissingFile(error)) return null;

				throw error;
			}
		});

		return files.filter((file) => file !== null).toSorted((a, b) => b.mtimeMs - a.mtimeMs);
	}

	/** First backup, newest first, whose checksum and manifest verify: rotation never deletes it. */
	private async findNewestVerifiedBackup(backups: ReadonlyArray<{ fileName: string }>): Promise<string | null> {
		for (const backup of backups) {
			const path = join(serverConfig.paths.backups, backup.fileName);
			try {
				const inspection = await cachedBackupManifestInspection(path);
				if (inspection.status === "valid") return backup.fileName;
			} catch (error) {
				if (!isMissingFile(error)) this.logger.warn("Could not verify backup during rotation", { fileName: backup.fileName, error });
			}
		}

		return null;
	}

	private async rotateBackups(protectedFileNames: readonly string[] = []): Promise<void> {
		return await runSafely(this, "rotateBackups", async () => {
			// Retention needs names and ages only. The full listing hashes every retained backup
			// (gigabytes of reads right after the new backup was written), which starved the
			// event loop on slow disks. A file without a manifest sidecar is not counted toward
			// retention and never deleted: it is either a legacy backup or a partial snapshot,
			// and it must not displace manifest-backed verified backups.
			const backups = await this.listBackupFilesNewestFirst();
			const maxRetainedBackups = serverConfig.database.backupRetentionCount;
			// Only automated backups are governed by the retention count. Manual, upload,
			// pre-update and migration/pre-restore copies live in their own pools and are never touched here.
			const managed: Array<{ fileName: string }> = [];
			for (const backup of backups) {
				if (!AUTOMATED_BACKUP_FILE_PATTERN.test(backup.fileName)) continue;
				if (await fileExists(backupManifestPath(join(serverConfig.paths.backups, backup.fileName)))) managed.push(backup);
			}
			if (managed.length <= maxRetainedBackups) return;

			const keep = new Set(managed.slice(0, maxRetainedBackups).map((backup) => backup.fileName));
			for (const fileName of protectedFileNames) keep.add(fileName);
			for (const fileName of this.protectedRestoreFiles) keep.add(fileName);
			// Pre-update copies named before 1.7 share the automated filename form; the update history
			// still links them, so keep every linked rollback point even if the count wants it gone.
			let linkedBackupFileNames: string[];
			try {
				linkedBackupFileNames = await updateHistoryRepository.listBackupFileNames();
			} catch (error) {
				// Never delete without knowing which rollback backups are still linked.
				this.logger.warn("Could not read linked update backups; skipping backup rotation", { error });
				return;
			}
			for (const fileName of linkedBackupFileNames) keep.add(fileName);
			const newestVerified = await this.findNewestVerifiedBackup(managed);
			if (newestVerified) keep.add(newestVerified);
			const toDelete = managed.filter((backup) => !keep.has(backup.fileName));
			await mapConcurrent(toDelete, systemResourcesService.getIoConcurrency(), (backup) => {
				this.logger.info("Removing old database backup", { fileName: backup.fileName });

				return this.deleteBackup(backup.fileName);
			});
		});
	}
}

export const databaseBackupService = new DatabaseBackupService();

/**
 * The path of a backup file inside the backups folder. Names that could leave
 * that folder are refused; a download names a `.sqlite` file, a delete does not.
 */
function resolveBackupPath(fileName: string, options: { requireSqliteSuffix: boolean }): string {
	if (fileName.includes("/") || fileName.includes("\\")) {
		throw new DomainError("validation", "Invalid backup file name", { code: "admin.invalid_backup_name" });
	}

	if (options.requireSqliteSuffix && !fileName.endsWith(".sqlite")) {
		throw new DomainError("validation", "Invalid backup file name", { code: "admin.invalid_backup_name" });
	}

	const fullPath = resolveConfinedPath(serverConfig.paths.backups, fileName);
	if (!fullPath) {
		throw new DomainError("validation", "Invalid backup file name", { code: "admin.invalid_backup_name" });
	}

	return fullPath;
}
