import { DAY, HOUR } from "@/config/server/server.constants";
import { sessionLifecycleService } from "@/modules/streaming/sessions/session-lifecycle.service";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { watchedHistoryRepository } from "@/repositories/users/watched-history/watched-history.repository";
import { databaseBackupService } from "@/services/admin/database/database-backup.service";
import { databaseMaintenanceService } from "@/services/admin/database/database-maintenance.service";
import { resourceAllocator } from "@/system/resource-allocator.service";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import type { BackupStatusRow, ChecklistCounts, ChecklistDependencies, PreMajorChecklist } from "./pre-major-checklist.types";

/** A backup older than a week is not a usable pre-major safety net. */
export const BACKUP_MAX_AGE_MS = 7 * DAY;

function backupBlocker(backupCount: number, hasVerifiedBackup: boolean, ageMs: number): string | null {
	if (!hasVerifiedBackup) return backupCount === 0 ? "backup_missing" : "backup_invalid";
	if (ageMs > BACKUP_MAX_AGE_MS) return "backup_stale";

	return null;
}

const defaultDependencies: ChecklistDependencies = {
	listBackups: () => databaseBackupService.listBackups(),
	countActiveStreams: () => sessionLifecycleService.getActiveSessions(),
	countPendingMigrations: async () => (await databaseMaintenanceService.getMigrationStatus()).pending,
	countCatalogRows: async () => {
		const [libraries, mediaFiles, titles, watchedHistory] = await Promise.all([
			librariesRepository.count(),
			mediaRepository.count(),
			metadataRepository.count(),
			watchedHistoryRepository.countAll(),
		]);

		return { libraries, mediaFiles, titles, watchedHistory };
	},
	diskSnapshot: () => resourceAllocator.getCurrentSnapshot()?.disk,
	now: () => new Date(),
};

interface ChecklistInputs {
	backups: readonly BackupStatusRow[];
	activeStreams: number;
	pendingMigrations: number;
	counts: ChecklistCounts;
	disk: { usedGb: number; totalGb: number; percent: number } | undefined;
	now: Date;
}

function buildChecklist({ backups, activeStreams, pendingMigrations, counts, disk, now }: ChecklistInputs): PreMajorChecklist {
	const validBackups = backups.filter((backup) => backup.manifestStatus === "valid" && Number.isFinite(Date.parse(backup.createdAt)));
	const newestValid = validBackups.toSorted((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
	const verifiedMs = newestValid ? Date.parse(newestValid.createdAt) : Number.NaN;
	const ageMs = newestValid ? Math.max(0, now.getTime() - verifiedMs) : Number.NaN;
	const backupStatus = backupBlocker(backups.length, Boolean(newestValid), ageMs);

	const blockingReasons: string[] = [];
	if (backupStatus) blockingReasons.push(backupStatus);
	if (activeStreams > 0) blockingReasons.push("active_streams");
	if (pendingMigrations > 0) blockingReasons.push("pending_migrations");

	return {
		ready: blockingReasons.length === 0,
		blockingReasons,
		items: {
			backup: {
				code: "backup",
				status: backupStatus ? "blocked" : "ok",
				details: {
					lastVerifiedAt: newestValid?.createdAt ?? null,
					ageHours: Number.isFinite(ageMs) ? Math.floor(ageMs / HOUR) : null,
					maxAgeHours: BACKUP_MAX_AGE_MS / HOUR,
					validBackups: validBackups.length,
				},
			},
			activeStreams: {
				code: "active_streams",
				status: activeStreams > 0 ? "blocked" : "ok",
				details: { count: activeStreams },
			},
			pendingMigrations: {
				code: "pending_migrations",
				status: pendingMigrations > 0 ? "blocked" : "ok",
				details: { count: pendingMigrations },
			},
			watchedHistory: {
				code: "watched_history",
				status: "ok",
				details: { count: counts.watchedHistory },
			},
			counts: {
				code: "counts",
				status: "ok",
				details: { libraries: counts.libraries, mediaFiles: counts.mediaFiles, titles: counts.titles },
			},
			diskSpace: {
				code: "disk_space",
				status: "ok",
				details: disk ? { usedGb: disk.usedGb, totalGb: disk.totalGb, percent: disk.percent } : null,
			},
		},
	};
}

/** Read-only pre-major readiness report. Every check is a bounded read; no paths leave the server. */
export class PreMajorChecklistService {
	readonly serviceName = "PreMajorChecklistService";
	readonly logger = createLogger("PreMajorChecklistService");

	private readonly dependencies: ChecklistDependencies;

	constructor(dependencies: ChecklistDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	async getChecklist(): Promise<PreMajorChecklist> {
		return await runSafely(this, "getChecklist", async () => {
			const activeStreams = this.dependencies.countActiveStreams();
			const [backups, pendingMigrations, counts] = await Promise.all([
				this.dependencies.listBackups(),
				this.dependencies.countPendingMigrations(),
				this.dependencies.countCatalogRows(),
			]);

			return buildChecklist({
				backups,
				activeStreams,
				pendingMigrations,
				counts,
				disk: this.dependencies.diskSnapshot(),
				now: this.dependencies.now(),
			});
		});
	}
}

/** Test seam: override the reads under test while keeping the real bounded catalog counts. */
export function createPreMajorChecklistService(overrides: Partial<ChecklistDependencies> = {}): PreMajorChecklistService {
	return new PreMajorChecklistService({ ...defaultDependencies, ...overrides });
}

export const preMajorChecklistService = new PreMajorChecklistService();
