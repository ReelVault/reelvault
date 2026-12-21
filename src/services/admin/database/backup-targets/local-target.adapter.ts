import { copyFile, mkdir, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

import { hashBackupFile } from "@/services/admin/database/backup-file-hash.utils";
import {
	backupInstanceId,
	backupManifestPath,
	inspectBackupManifest,
	readBackupManifestSummary,
} from "@/services/admin/database/backup-manifest.utils";
import { constantTimeEquals } from "@/utils/crypto/crypto.utils";
import { DomainError, isMissingFile } from "@/utils/errors/domain.errors";
import { getFileLinkStats, restrictToOwnerSync, statWithTimeout, withTempPath } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { safeParseJson } from "@/utils/text/json.utils";
import { isNonEmptyString, isRecord } from "@/utils/types/type.utils";

import type { BackupReplication, LocalBackupTarget } from "./backup-targets.types";
import { BACKUP_FILE_PATTERN, backupManifestName, newestVerifiedHint, selectBackupsToDelete, targetError } from "./backup-targets.utils";

export const localTargetLogger = createLogger("LocalBackupTarget");

/**
 * An upload copies through `<backup>.<uuid>.tmp` (and its manifest twin) in this directory, and a
 * copy takes seconds. A temp far older than a day belongs to a dead process, not a live upload —
 * the same age gate the main backups directory sweeps its staging files with.
 */
const ABANDONED_COPY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const ABANDONED_COPY_PATTERN =
	/^reelvault_backup_.+\.sqlite(?:\.manifest\.json)?\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

function verificationFailed(id: string): DomainError {
	return targetError("backup.target_verification_failed", "Copied backup does not match its manifest", id);
}

async function copyAtomically(source: string, destination: string, id: string): Promise<void> {
	try {
		await withTempPath(
			destination,
			".tmp",
			async (tempPath) => {
				await copyFile(source, tempPath);
				// A backup copy is a full database copy: owner-only before it becomes visible under its final name.
				restrictToOwnerSync(tempPath);
				await rename(tempPath, destination);
			},
			{ cleanupOnFailureOnly: true },
		);
	} catch (error) {
		throw targetError("backup.target_write_failed", "Could not copy the backup to the local target", id, error);
	}
}

/**
 * Creates the target folder owner-only when it is missing. An existing operator folder is never chmodded:
 * its mode belongs to the operator, and a non-owner-only mode is logged as a warning instead. The target
 * must be a real directory, not a regular file or a symbolic link.
 */
async function ensureTargetDirectory(target: LocalBackupTarget): Promise<void> {
	const linkStats = await getFileLinkStats(target.dir);
	if (linkStats && (linkStats.isSymbolicLink() || !linkStats.isDirectory())) {
		throw targetError("backup.target_invalid", "Local backup target must be a directory and not a symbolic link", target.id);
	}
	let stats = await statWithTimeout(target.dir).catch((error: unknown) => {
		if (isMissingFile(error)) return null;
		throw error;
	});
	if (!stats) {
		await mkdir(target.dir, { recursive: true, mode: 0o700 });
		restrictToOwnerSync(target.dir, "directory");
		stats = await statWithTimeout(target.dir);
	}
	if (!stats.isDirectory()) {
		throw targetError("backup.target_invalid", "Local backup target must be a directory", target.id);
	}
	if ((stats.mode & 0o077) !== 0) {
		localTargetLogger.warn("Local backup target directory is not owner-only; leaving its mode unchanged", {
			targetId: target.id,
			dir: target.dir,
			mode: (stats.mode & 0o777).toString(8),
		});
	}
}

/** Copies the SQLite file and its sidecar, then re-reads both from the destination before accepting them. */
export async function uploadLocal(target: LocalBackupTarget, replication: BackupReplication): Promise<void> {
	await ensureTargetDirectory(target);
	const destination = join(target.dir, replication.fileName);
	// awaits: sequential — the database and its sidecar are copied, then verified, in that order
	await copyAtomically(replication.filePath, destination, target.id);
	await copyAtomically(backupManifestPath(replication.filePath), join(target.dir, backupManifestName(replication.fileName)), target.id);
	const inspection = await inspectBackupManifest(destination);
	if (inspection.status !== "valid" || !constantTimeEquals(inspection.manifest?.sha256 ?? "", replication.manifest.sha256)) {
		throw verificationFailed(target.id);
	}
}

async function isVerifiedCopy(dir: string, fileName: string): Promise<boolean> {
	const raw = await Bun.file(join(dir, backupManifestName(fileName)))
		.text()
		.catch(() => null);
	const manifest = safeParseJson(raw);
	if (!(isRecord(manifest) && isNonEmptyString(manifest.sha256))) return false;

	const { sha256 } = await hashBackupFile(join(dir, fileName));

	return constantTimeEquals(sha256, manifest.sha256);
}

async function findNewestVerified(dir: string, names: readonly string[]): Promise<string | null> {
	for (const name of names) {
		if (await isVerifiedCopy(dir, name)) return name;
	}

	return null;
}

export async function testLocal(target: LocalBackupTarget): Promise<void> {
	try {
		await ensureTargetDirectory(target);
	} catch (error) {
		if (error instanceof DomainError && error.code === "backup.target_invalid") throw error;
		throw targetError("backup.target_unreachable", "Local backup directory cannot be created", target.id, error);
	}
}

/**
 * Removes copies a dead process left mid-upload in the target directory. Each candidate is
 * statted on its own: a fresh temp (a live upload in another process) is never touched, and one
 * that cannot be statted or removed is logged and skipped.
 */
async function sweepAbandonedCopies(dir: string, entries: readonly string[]): Promise<void> {
	for (const name of entries) {
		if (!ABANDONED_COPY_PATTERN.test(name)) continue;

		try {
			const path = join(dir, name);
			const stats = await statWithTimeout(path);
			if (!stats.isFile()) continue;
			if (Date.now() - stats.mtimeMs <= ABANDONED_COPY_MAX_AGE_MS) continue;

			await unlink(path);
			localTargetLogger.info("Removed abandoned backup copy temp", { fileName: name });
		} catch (error) {
			if (isMissingFile(error)) continue;

			localTargetLogger.warn("Failed to remove abandoned backup copy temp", { fileName: name, error });
		}
	}
}

/**
 * Prunes old copies in the target directory; the newest verified copy is always kept.
 * `verifiedFileName` is the copy the caller just uploaded and verified, so it is not verified again.
 */
export async function applyLocalRetention(target: LocalBackupTarget, verifiedFileName: string | null = null): Promise<string[]> {
	const entries = await readdir(target.dir).catch(() => [] as string[]);
	const [, instanceId] = await Promise.all([sweepAbandonedCopies(target.dir, entries), backupInstanceId()]);
	const names: string[] = [];
	for (const name of entries
		.filter((entry) => BACKUP_FILE_PATTERN.test(entry))
		.toSorted()
		.toReversed()) {
		try {
			const inspection = await readBackupManifestSummary(join(target.dir, name));
			if (inspection.status === "valid" && inspection.manifest?.instanceId === instanceId) names.push(name);
		} catch (error) {
			if (!isMissingFile(error)) throw error;
		}
	}
	const hinted = newestVerifiedHint(names, verifiedFileName);
	const newestVerified = hinted ?? (await findNewestVerified(target.dir, names));
	const toDelete = selectBackupsToDelete(names, target.retentionCount, newestVerified);

	for (const name of toDelete) {
		await Promise.all([unlink(join(target.dir, name)), unlink(join(target.dir, backupManifestName(name))).catch(() => null)]);
	}

	return toDelete;
}
