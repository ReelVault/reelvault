import { copyFile, mkdir, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { hashBackupFile } from "@/services/admin/database/backup-file-hash.utils";
import { backupManifestPath, inspectBackupManifest } from "@/services/admin/database/backup-manifest.utils";
import { constantTimeEquals } from "@/utils/crypto/crypto.utils";
import type { DomainError } from "@/utils/errors/domain.errors";
import { withTempPath } from "@/utils/filesystem/file.utils";
import { safeParseJson } from "@/utils/text/json.utils";
import { isNonEmptyString, isRecord } from "@/utils/types/type.utils";
import type { BackupReplication, LocalBackupTarget } from "./backup-targets.types";
import { BACKUP_FILE_PATTERN, backupManifestName, selectBackupsToDelete, targetError } from "./backup-targets.utils";

function verificationFailed(id: string): DomainError {
	return targetError("backup.target_verification_failed", "Copied backup does not match its manifest", id);
}

async function copyAtomically(source: string, destination: string, id: string): Promise<void> {
	try {
		await withTempPath(
			destination,
			".tmp",
			async (tempPath) => {
				// awaits: sequential — the copy is complete before it is promoted over an older backup
				await copyFile(source, tempPath);
				await rename(tempPath, destination);
			},
			{ cleanupOnFailureOnly: true },
		);
	} catch (error) {
		throw targetError("backup.target_write_failed", "Could not copy the backup to the local target", id, error);
	}
}

/** Copies the SQLite file and its sidecar, then re-reads both from the destination before accepting them. */
export async function uploadLocal(target: LocalBackupTarget, replication: BackupReplication): Promise<void> {
	await mkdir(target.dir, { recursive: true });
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
		await mkdir(target.dir, { recursive: true });
	} catch (error) {
		throw targetError("backup.target_unreachable", "Local backup directory cannot be created", target.id, error);
	}
}

/** Prunes old copies in the target directory; the newest verified copy is always kept. */
export async function applyLocalRetention(target: LocalBackupTarget): Promise<string[]> {
	const entries = await readdir(target.dir).catch(() => [] as string[]);
	const names = entries
		.filter((name) => BACKUP_FILE_PATTERN.test(name))
		.toSorted()
		.toReversed();
	const newestVerified = await findNewestVerified(target.dir, names);
	const toDelete = selectBackupsToDelete(names, target.retentionCount, newestVerified);

	for (const name of toDelete) {
		await Promise.all([unlink(join(target.dir, name)), unlink(join(target.dir, backupManifestName(name))).catch(() => null)]);
	}

	return toDelete;
}
