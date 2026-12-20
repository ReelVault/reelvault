import type { AdminDatabaseBackup } from "@reelvault/sdk/common";
import { env } from "@/config/env.config";
import { SERVER_VERSION } from "@/config/version.constants";
import { databaseMaintenanceRepository } from "@/repositories/admin/database-maintenance.repository";
import { loadOrCreateInstanceId } from "@/system/discovery.service";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { constantTimeEquals, secretFingerprint } from "@/utils/crypto/crypto.utils";
import { fileExists, statWithTimeout, writeFileAtomic } from "@/utils/filesystem/file.utils";
import { isFiniteNumber, isNonEmptyString, isRecord } from "@/utils/types/type.utils";
import { hashBackupFile } from "./backup-file-hash.utils";

/** Timestamped names created by automated rotation; manual, upload, pre-update and pre-restore copies carry an infix. */
export const AUTOMATED_BACKUP_FILE_PATTERN = /^reelvault_backup_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}\.sqlite$/;

/** Bumped only when the fields or their meaning change; old formats are reported as invalid, never silently accepted. */
export const BACKUP_MANIFEST_FORMAT_VERSION = 1;

const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const MANIFEST_STATUS_CACHE_MAX_ENTRIES = 64;
/** A same-size/same-mtime byte swap must not serve a stale verdict forever; listings re-verify within this window. */
const MANIFEST_STATUS_CACHE_TTL_MS = 5 * 60 * 1000;

export interface ManifestStatusCacheOptions {
	readonly ttlMs?: number | undefined;
}

/**
 * Listings reuse a verification while the backup's size and mtime still describe
 * the bytes that were hashed. Download and restore call `inspectBackupManifest`
 * directly, so the swap always verifies the file in front of them.
 */
export function createManifestStatusCache(options: ManifestStatusCacheOptions = {}): MemoryCache<BackupManifestInspection> {
	return new MemoryCache<BackupManifestInspection>({
		ttlMs: options.ttlMs ?? MANIFEST_STATUS_CACHE_TTL_MS,
		maxSize: MANIFEST_STATUS_CACHE_MAX_ENTRIES,
		name: "backup-manifest-status",
	});
}

const manifestStatusCache = createManifestStatusCache();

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
	/** Tag of the BETTER_AUTH_SECRET that sealed this database's stored secrets; absent on older manifests. */
	secretFingerprint?: string | undefined;
	/** Data-directory identity of the server that wrote this manifest; target retention only prunes its own copies. */
	instanceId?: string | undefined;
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

export function isBackupManifest(value: unknown): value is BackupManifest {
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
		(value.schemaVersion === null || isNonEmptyString(value.schemaVersion)) &&
		(value.secretFingerprint === undefined || isNonEmptyString(value.secretFingerprint)) &&
		(value.instanceId === undefined || isNonEmptyString(value.instanceId))
	);
}

let instanceIdPromise: Promise<string> | undefined;

/** The stable data-directory identity recorded in new manifests and used to scope target retention. */
export async function backupInstanceId(): Promise<string> {
	instanceIdPromise ??= loadOrCreateInstanceId(env.ROOT_DIR);

	return await instanceIdPromise;
}

/**
 * Writes a manifest atomically next to a freshly created backup. A failed write must fail the backup that needs it.
 * Callers that back up a database other than the configured one pass its tags explicitly.
 */
export async function writeBackupManifest(
	backupPath: string,
	options: {
		createdAt?: string | undefined;
		migrationTags?: string[] | undefined;
		/** False for an uploaded backup: its data was sealed by another server's secret, which this one cannot know. */
		includeSecretFingerprint?: boolean | undefined;
	} = {},
): Promise<BackupManifest> {
	let migrationTags = options.migrationTags;
	if (!migrationTags) {
		const { tags, applied } = databaseMaintenanceRepository.getMigrationStatus();
		migrationTags = tags.slice(0, applied);
	}
	const [{ sha256, sizeBytes }, instanceId] = await Promise.all([hashBackupFile(backupPath), backupInstanceId()]);

	const manifest: BackupManifest = {
		formatVersion: BACKUP_MANIFEST_FORMAT_VERSION,
		sha256,
		sizeBytes,
		createdAt: options.createdAt ?? new Date().toISOString(),
		serverVersion: SERVER_VERSION,
		migrationTags,
		schemaVersion: migrationTags.at(-1) ?? null,
		instanceId,
		// Lets a later restore tell whether this backup's stored secrets can still be decrypted.
		...(options.includeSecretFingerprint === false ? {} : { secretFingerprint: secretFingerprint(env.BETTER_AUTH_SECRET) }),
	};

	const manifestPath = backupManifestPath(backupPath);
	// The manifest names the hashed database and its migration tags; beside a 0600 backup it is owner-only too.
	await writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, "\t")}\n`, { durable: true, chmod: 0o600 });

	return manifest;
}

/**
 * Cheap manifest read for metrics/list badges: validates the manifest and the
 * file size, but does not hash the whole backup. Download and restore always
 * use `inspectBackupManifest`, which verifies the checksum.
 */
export async function readBackupManifestSummary(backupPath: string): Promise<BackupManifestInspection> {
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

	return { status: "valid", manifest: parsed };
}

/** Full verification for download and restore: the cheap checks plus the checksum and migration tags. */
export async function inspectBackupManifest(backupPath: string): Promise<BackupManifestInspection> {
	const summary = await readBackupManifestSummary(backupPath);
	if (summary.status !== "valid" || !summary.manifest) return summary;

	const parsed = summary.manifest;
	const { sha256, sizeBytes } = await hashBackupFile(backupPath);
	if (sizeBytes !== parsed.sizeBytes) return invalid("size_mismatch");
	if (!constantTimeEquals(sha256, parsed.sha256)) return invalid("checksum_mismatch");

	if (parsed.schemaVersion !== (parsed.migrationTags.at(-1) ?? null)) return invalid("migration_tags_mismatch");
	const migrationCount = databaseMaintenanceRepository.getBackupMigrationCount(backupPath);
	if (migrationCount !== parsed.migrationTags.length) return invalid("migration_tags_mismatch");

	return { status: "valid", manifest: parsed };
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
	if (left.length !== right.length) return false;

	return left.every((value, index) => value === right[index]);
}

/**
 * Verification for a backup whose manifest was just written in this process: the sidecar read back
 * from disk must be exactly the manifest `writeBackupManifest` returned. Comparing the two fields
 * proves the write landed intact without hashing the backup a second time. Download and restore
 * still call `inspectBackupManifest`, which re-hashes the bytes. A backup mutated between the
 * manifest write and this check is caught only when it changes size or fails `quick_check`.
 */
export async function verifyWrittenBackupManifest(backupPath: string, expectedManifest: BackupManifest): Promise<BackupManifestInspection> {
	const summary = await readBackupManifestSummary(backupPath);
	if (summary.status !== "valid" || !summary.manifest) return summary;

	const parsed = summary.manifest;
	if (parsed.sizeBytes !== expectedManifest.sizeBytes) return invalid("size_mismatch");
	if (!constantTimeEquals(parsed.sha256, expectedManifest.sha256)) return invalid("checksum_mismatch");
	if (!sameStringArray(parsed.migrationTags, expectedManifest.migrationTags)) return invalid("migration_tags_mismatch");
	if (parsed.schemaVersion !== expectedManifest.schemaVersion) return invalid("migration_tags_mismatch");
	if (parsed.secretFingerprint !== expectedManifest.secretFingerprint) return invalid("malformed_manifest");
	if (parsed.instanceId !== expectedManifest.instanceId) return invalid("malformed_manifest");
	if (
		parsed.formatVersion !== expectedManifest.formatVersion ||
		parsed.createdAt !== expectedManifest.createdAt ||
		parsed.serverVersion !== expectedManifest.serverVersion
	) {
		return invalid("malformed_manifest");
	}

	return { status: "valid", manifest: parsed };
}

function manifestStatusKey(backupPath: string, stats: { size: number; mtimeMs: number }): string {
	return `${backupPath}|${stats.size}|${stats.mtimeMs}`;
}

/**
 * Full inspection for admin listings and replication: one verification per unchanged file instead of a full read on
 * every call. Concurrent callers share the verification in flight, so a file is hashed once however many ask at once.
 * A changed size or mtime misses the key and re-verifies, exactly as a fresh `inspectBackupManifest` would.
 */
export async function cachedBackupManifestInspection(
	backupPath: string,
	cache: MemoryCache<BackupManifestInspection> = manifestStatusCache,
): Promise<BackupManifestInspection> {
	const stats = await statWithTimeout(backupPath);

	return await cache.getOrSet(manifestStatusKey(backupPath, stats), async () => await inspectBackupManifest(backupPath));
}

/** Drops every remembered inspection of one backup, e.g. after the file is deleted and its path may be reused. */
export function forgetBackupManifestInspection(backupPath: string): void {
	manifestStatusCache.deleteWhere((key) => key.startsWith(`${backupPath}|`));
}

/** Records a verification that has just passed for this file, so the next listing does not hash the same bytes again. */
export async function rememberBackupManifestInspection(backupPath: string, inspection: BackupManifestInspection): Promise<void> {
	const stats = await statWithTimeout(backupPath);
	manifestStatusCache.set(manifestStatusKey(backupPath, stats), inspection);
}
