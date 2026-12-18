import { FS_STAT_TIMEOUT_MS } from "@/config/server/server.constants";
import { hashFileStream } from "@/utils/filesystem/file-hash.utils";

/**
 * Streams a backup through SHA-256, counting the bytes actually read. Each
 * read carries its own deadline (per chunk, not for the whole file, so a
 * slow-but-live large backup still hashes): a dead mount whose read never
 * returns times out instead of holding the inspection forever, and the
 * reader is cancelled fire-and-forget, since the cancel itself may hang.
 */
export async function hashBackupFile(
	path: string,
	readTimeoutMs: number = FS_STAT_TIMEOUT_MS,
): Promise<{ sha256: string; sizeBytes: number }> {
	return await hashFileStream(path, { readTimeoutMs });
}

/** Hash for comparing a restored SQLite file with the staged snapshot despite the WAL header rewrite. */
export async function hashSqliteContentFile(
	path: string,
	readTimeoutMs: number = FS_STAT_TIMEOUT_MS,
): Promise<{ sha256: string; sizeBytes: number }> {
	return await hashFileStream(path, { readTimeoutMs, normalizeFirstChunk: true });
}
