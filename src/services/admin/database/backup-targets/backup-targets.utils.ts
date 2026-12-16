import type { ErrorCode } from "@reelvault/sdk/common";
import { DomainError } from "@/utils/errors/domain.errors";

/** Backup names are timestamped, so lexical order is chronological order. */
export const BACKUP_FILE_PATTERN = /^reelvault_backup_.+\.sqlite$/;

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
 * Keeps the newest `keepCount` copies and the newest verified copy whatever the
 * count says. A verified copy is never eligible for deletion.
 */
export function selectBackupsToDelete(names: readonly string[], keepCount: number, newestVerified: string | null): string[] {
	const newestFirst = [...names].toSorted().toReversed();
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
