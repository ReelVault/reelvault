import { rename } from "node:fs/promises";
import type { AdminDatabaseBackup } from "@reelvault/sdk/common";
import { SERVER_VERSION } from "@/config/version.constants";
import { databaseMaintenanceRepository } from "@/repositories/database-maintenance.repository";
import { constantTimeEquals, createHash } from "@/utils/crypto.utils";
import { fileExists, statWithTimeout, withTempPath } from "@/utils/file.utils";
import { isFiniteNumber, isNonEmptyString, isRecord } from "@/utils/type.utils";

/** Bumped only when the fields or their meaning change; old formats are reported as invalid, never silently accepted. */
export const BACKUP_MANIFEST_FORMAT_VERSION = 1;

const SHA256_PATTERN = /^[a-f0-9]{64}$/;

/** The sidecar next to a `.sqlite` backup that describes the exact bytes in that file. */
export interface BackupManifest {
	formatVersion: number;
	sha256: string;
	sizeBytes: number;
	createdAt: string;
	serverVersion: string;
	/** Migration tags applied when the backup was taken, in the order the server applies them. */
	migrationTags: string[];
	/** Latest applied migration tag, or `null` for a database with no migrations yet. */
	schemaVersion: string | null;
}

export type BackupManifestStatus = "valid" | "legacy" | "invalid";

export type BackupManifestReason =
	| "malformed_manifest"
	| "unsupported_format"
	| "size_mismatch"
	| "migration_tags_mismatch"
	| "checksum_mismatch";

export interface BackupManifestInspection {
	status: BackupManifestStatus;
	reason?: BackupManifestReason | undefined;
	manifest?: BackupManifest | undefined;
}

/** Backup DTO plus the additive manifest status exposed by the admin API. */
export type AdminBackupWithManifest = AdminDatabaseBackup & { manifestStatus: BackupManifestStatus };

export function backupManifestPath(backupPath: string): string {
	return `${backupPath}.manifest.json`;
}

function invalid(reason: BackupManifestReason): BackupManifestInspection {
	return { status: "invalid", reason };
}

function isBackupManifest(value: unknown): value is BackupManifest {
	if (!isRecord(value)) return false;

	return (
		Number.isInteger(value.formatVersion) &&
		typeof value.sha256 === "string" &&
		SHA256_PATTERN.test(value.sha256) &&
		isFiniteNumber(value.sizeBytes) &&
		Number.isInteger(value.sizeBytes) &&
		value.sizeBytes >= 0 &&
		isNonEmptyString(value.createdAt) &&
		isNonEmptyString(value.serverVersion) &&
		Array.isArray(value.migrationTags) &&
		value.migrationTags.every(isNonEmptyString) &&
		(value.schemaVersion === null || isNonEmptyString(value.schemaVersion))
	);
}

/** Streams the file so a multi-gigabyte backup never has to be held in memory. */
async function sha256AndSize(path: string): Promise<{ sha256: string; sizeBytes: number }> {
	const hasher = createHash("sha256");
	const reader = Bun.file(path).stream().getReader();
	let sizeBytes = 0;

	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;

		sizeBytes += value.byteLength;
		hasher.update(value);
	}

	return { sha256: hasher.digest("hex"), sizeBytes };
}

/** Writes a manifest atomically next to a freshly created backup. A failed write must fail the backup that needs it. */
export async function writeBackupManifest(backupPath: string, options: { createdAt?: string | undefined } = {}): Promise<BackupManifest> {
	const { tags, applied } = databaseMaintenanceRepository.getMigrationStatus();
	const migrationTags = tags.slice(0, applied);
	const { sha256, sizeBytes } = await sha256AndSize(backupPath);

	const manifest: BackupManifest = {
		formatVersion: BACKUP_MANIFEST_FORMAT_VERSION,
		sha256,
		sizeBytes,
		createdAt: options.createdAt ?? new Date().toISOString(),
		serverVersion: SERVER_VERSION,
		migrationTags,
		schemaVersion: migrationTags.at(-1) ?? null,
	};

	const manifestPath = backupManifestPath(backupPath);
	await withTempPath(manifestPath, ".tmp", async (tempPath) => {
		// awaits: sequential — the temp file is promoted only after its full contents are on disk
		await Bun.write(tempPath, `${JSON.stringify(manifest, null, "\t")}\n`);
		await rename(tempPath, manifestPath);
	});

	return manifest;
}

/**
 * Checks a backup's sidecar without modifying the backup: missing means a legacy
 * backup from before manifests, present means every recorded fact must still hold.
 */
export async function inspectBackupManifest(backupPath: string): Promise<BackupManifestInspection> {
	const manifestPath = backupManifestPath(backupPath);
	if (!(await fileExists(manifestPath))) return { status: "legacy" };

	let parsed: unknown;
	try {
		parsed = JSON.parse(await Bun.file(manifestPath).text());
	} catch {
		return invalid("malformed_manifest");
	}
	if (!isBackupManifest(parsed)) return invalid("malformed_manifest");
	if (parsed.formatVersion !== BACKUP_MANIFEST_FORMAT_VERSION) return invalid("unsupported_format");

	const stats = await statWithTimeout(backupPath);
	if (stats.size !== parsed.sizeBytes) return invalid("size_mismatch");

	const { sha256, sizeBytes } = await sha256AndSize(backupPath);
	if (sizeBytes !== parsed.sizeBytes) return invalid("size_mismatch");
	if (!constantTimeEquals(sha256, parsed.sha256)) return invalid("checksum_mismatch");

	if (parsed.schemaVersion !== (parsed.migrationTags.at(-1) ?? null)) return invalid("migration_tags_mismatch");
	const migrationCount = databaseMaintenanceRepository.getBackupMigrationCount(backupPath);
	if (migrationCount !== parsed.migrationTags.length) return invalid("migration_tags_mismatch");

	return { status: "valid", manifest: parsed };
}
