import { systemSettingsStore } from "@/config/system-settings.store";
import { cachedBackupManifestInspection } from "@/services/admin/database/backup-manifest.utils";
import { activeLibraryRootPaths } from "@/services/libraries/libraries.utils";
import { timeoutSignal } from "@/utils/async/cancellation.utils";
import { cataloguedErrorCode, errorCodeOf, isMissingFile } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

import { getTargetStatus, pruneTargetStatuses, recordTargetFailure, recordTargetSuccess } from "./backup-targets.store";
import type { BackupReplication, BackupTarget, BackupTargetView, ReplicableBackup, TargetResult } from "./backup-targets.types";
import { replicationTimeoutMs, targetError } from "./backup-targets.utils";
import {
	BACKUP_TARGETS_SETTING_KEY,
	localTargetConflictsWithRoots,
	parseBackupTargets,
	redactBackupTarget,
} from "./backup-targets.validator";
import { applyLocalRetention, testLocal, uploadLocal } from "./local-target.adapter";
import { applyS3Retention, testS3, uploadS3 } from "./s3-target.adapter";
import { applySftpRetention, testSftp, uploadSftp } from "./sftp-target.adapter";

const logger = createLogger("BackupTargetsService");

function configuredTargets(): BackupTarget[] {
	return parseBackupTargets(systemSettingsStore.get(BACKUP_TARGETS_SETTING_KEY));
}

function findTarget(id: string, targets: readonly BackupTarget[]): BackupTarget {
	const target = targets.find((item) => item.id === id);
	if (!target) throw targetError("backup.target_not_found", "Offsite backup target not found", id);

	return target;
}

/** Library roots can be added after a local target was saved; check the current roots before writing or testing it. */
async function assertLocalTargetAllowed(target: BackupTarget): Promise<void> {
	if (target.type !== "local") return;
	const libraryRoots = await activeLibraryRootPaths();
	if (localTargetConflictsWithRoots(target.dir, libraryRoots)) {
		throw targetError("backup.target_invalid", "Local backup target overlaps the server data directory or a library root", target.id);
	}
}

async function replicationOf(backup: ReplicableBackup): Promise<BackupReplication | null> {
	// Reuse the verification remembered at creation/listing (keyed by path|size|mtime) instead of hashing the
	// whole backup again; a file changed since then misses the key and is re-verified in full.
	let inspection: Awaited<ReturnType<typeof cachedBackupManifestInspection>>;
	try {
		inspection = await cachedBackupManifestInspection(backup.filePath);
	} catch (error) {
		if (isMissingFile(error)) return null;
		throw error;
	}
	if (inspection.status !== "valid" || !inspection.manifest) return null;

	return { fileName: backup.fileName, filePath: backup.filePath, manifest: inspection.manifest };
}

async function replicateToTarget(target: BackupTarget, replication: BackupReplication, signal: AbortSignal): Promise<void> {
	if (target.type === "local") {
		// awaits: sequential — retention must see the copy just uploaded
		await uploadLocal(target, replication);
		await applyLocalRetention(target, replication.fileName);
		return;
	}
	// A remote replica moves the database twice (upload + verification), so a
	// size-scaled deadline keeps a stalled endpoint from hanging the backup worker forever.
	const boundedSignal = timeoutSignal(replicationTimeoutMs(replication.manifest.sizeBytes * 2), signal);

	if (target.type === "s3") {
		// awaits: sequential — retention must see the objects just uploaded
		await uploadS3(target, replication, boundedSignal);
		await applyS3Retention(target, boundedSignal, replication.fileName);
		return;
	}

	// awaits: sequential — retention must see the copy just uploaded
	await uploadSftp(target, replication, boundedSignal);
	await applySftpRetention(target, boundedSignal, replication.fileName);
}

async function testTarget(target: BackupTarget, signal: AbortSignal): Promise<void> {
	if (target.type === "local") {
		await testLocal(target);
		return;
	}

	if (target.type === "s3") {
		await testS3(target, signal);
		return;
	}

	await testSftp(target, signal);
}

function list(): BackupTargetView[] {
	const targets = configuredTargets();
	pruneTargetStatuses(targets.map((target) => target.id));

	return targets.map((target) => ({ target: redactBackupTarget(target), status: getTargetStatus(target.id) }));
}

async function test(id: string, signal: AbortSignal): Promise<TargetResult> {
	const target = findTarget(id, configuredTargets());
	await assertLocalTargetAllowed(target);
	try {
		await testTarget(target, signal);
		recordTargetSuccess(id);

		return { id, ok: true, code: null, fileName: null };
	} catch (error) {
		recordTargetFailure(
			id,
			cataloguedErrorCode(errorCodeOf(error, "backup.target_unreachable"), "backup.target_unreachable") ?? "backup.target_unreachable",
		);
		throw error;
	}
}

async function run(id: string, signal: AbortSignal): Promise<TargetResult> {
	const target = findTarget(id, configuredTargets());
	// awaits: sequential — the current library roots must pass before the backup worker is loaded
	await assertLocalTargetAllowed(target);
	const { databaseBackupService } = await import("@/services/admin/database/database-backup.service");
	const latest = (await databaseBackupService.listBackups()).find((backup) => backup.manifestStatus === "valid");
	if (!latest) throw targetError("backup.no_verified_backup", "No verified backup is available to replicate", id);

	const replication = await replicationOf(latest);
	if (!replication) throw targetError("backup.no_verified_backup", "The latest backup no longer verifies", id);

	try {
		await replicateToTarget(target, replication, signal);
		recordTargetSuccess(id);

		return { id, ok: true, code: null, fileName: latest.fileName };
	} catch (error) {
		recordTargetFailure(
			id,
			cataloguedErrorCode(errorCodeOf(error, "backup.target_write_failed"), "backup.target_write_failed") ?? "backup.target_write_failed",
		);
		throw error;
	}
}

/** Called from the verified-backup path. One target's failure never loses the local backup or blocks the others. */
async function replicate(backup: ReplicableBackup): Promise<TargetResult[]> {
	let targets: BackupTarget[];
	try {
		targets = configuredTargets().filter((target) => target.enabled);
	} catch (error) {
		logger.error("Invalid offsite backup target settings", error);

		return [];
	}
	if (targets.length === 0) return [];

	const replication = await replicationOf(backup);
	if (!replication) {
		logger.error("Backup manifest no longer verifies before replication", { fileName: backup.fileName });

		return [];
	}

	const results: TargetResult[] = [];
	for (const target of targets) {
		try {
			// awaits: sequential — a refused target is recorded without starting its copy or retention
			await assertLocalTargetAllowed(target);
			await replicateToTarget(target, replication, new AbortController().signal);
			recordTargetSuccess(target.id);
			results.push({ id: target.id, ok: true, code: null, fileName: replication.fileName });
		} catch (error) {
			const code =
				cataloguedErrorCode(errorCodeOf(error, "backup.target_write_failed"), "backup.target_write_failed") ?? "backup.target_write_failed";
			recordTargetFailure(target.id, code);
			logger.error("Offsite backup replication failed", { targetId: target.id, code });
			results.push({ id: target.id, ok: false, code, fileName: null });
		}
	}

	return results;
}

export const backupTargetsService = { list, test, run, replicate };
