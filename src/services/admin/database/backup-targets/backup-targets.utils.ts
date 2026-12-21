import type { ErrorCode } from "@reelvault/sdk/common";

import { AUTOMATED_BACKUP_FILE_PATTERN } from "@/services/admin/database/backup-manifest.utils";
import { DomainError } from "@/utils/errors/domain.errors";

/** Automated backup names are timestamped, so lexical order is chronological order; manual/pre-update/upload copies are never rotated. */
export const BACKUP_FILE_PATTERN = AUTOMATED_BACKUP_FILE_PATTERN;

/** Conservative replica transfer floor plus a fixed connect/handshake allowance. */
const REPLICATION_BASE_TIMEOUT_MS = 30_000;
const MIN_REPLICATION_BYTES_PER_SECOND = 128 * 1024;

/** Size-scaled deadline for one target replication (database + manifest upload and verification). */
export function replicationTimeoutMs(sizeBytes: number): number {
	return REPLICATION_BASE_TIMEOUT_MS + Math.ceil(Math.max(0, sizeBytes) / MIN_REPLICATION_BYTES_PER_SECOND) * 1000;
}

export function backupManifestName(fileName: string): string {
	return `${fileName}.manifest.json`;
}

/** Joins a remote directory or object prefix with a file name, without doubling the separator. */
export function joinRemoteDir(dir: string, name: string): string {
	if (dir === "") return name;

	return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

/**
 * Reuses a verification made moments earlier: the hinted file counts as verified only while it
 * is the newest candidate, which is exactly the name a full verification checks first. The one
 * divergence is corruption (or a vanished manifest) of that head copy between the upload's
 * verification and retention, where a full verification keeps one more file - SFTP, which drops
 * names without a manifest before scanning, falls back on the vanished-manifest case.
 */
export function newestVerifiedHint(candidates: readonly string[], verifiedFileName: string | null): string | null {
	if (verifiedFileName === null || candidates[0] !== verifiedFileName) return null;

	return verifiedFileName;
}

/**
 * Newest first for timestamped backup names. A direct comparator sorts in one
 * pass without the default sort's per-comparison string conversion, and
 * `toSorted` already copies, so no second reversed copy is built.
 */
export function compareBackupNamesDescending(left: string, right: string) {
	if (left === right) return 0;

	return left < right ? 1 : -1;
}

/**
 * Keeps the newest `keepCount` copies and the newest verified copy whatever the
 * count says. A verified copy is never eligible for deletion.
 */
export function selectBackupsToDelete(names: readonly string[], keepCount: number, newestVerified: string | null): string[] {
	const newestFirst = names.toSorted(compareBackupNamesDescending);
	const keep = new Set(newestFirst.slice(0, Math.max(1, keepCount)));
	if (newestVerified !== null && newestFirst.includes(newestVerified)) keep.add(newestVerified);

	return newestFirst.filter((name) => !keep.has(name));
}

/** One stable error per target failure, independent of the transport that produced it. */
export function targetError(code: ErrorCode, message: string, id: string, cause?: unknown): DomainError {
	let category: "not_found" | "validation" | "internal" = "internal";
	if (code === "backup.target_not_found") category = "not_found";
	if (code === "backup.target_invalid") category = "validation";

	return new DomainError(category, message, { code, params: { id }, ...(cause === undefined ? {} : { cause }) });
}
