import { FS_STAT_TIMEOUT_MS } from "@/config/server/server.constants";
import { createLoopYielder } from "@/utils/async/event-loop.utils";
import { detachCatching, withTimeout } from "@/utils/async/promise.utils";
import { createHash } from "@/utils/crypto/crypto.utils";

/** Work between event-loop hand-backs while hashing, so a large backup cannot hold the loop between stream chunks. */
const BACKUP_HASH_SLICE_MS = 2;
/** SQLite header fields: magic at 0..15, format versions 18/19, change counter 24..27, version-valid-for 92..95. */
const SQLITE_MAGIC = new TextEncoder().encode("SQLite format 3\0");
const SQLITE_HEADER_BYTES = 100;

/**
 * Opening a rollback-journal snapshot and running `PRAGMA journal_mode = WAL` rewrites only
 * these header fields; the database pages stay byte-identical. Normalize them so a restore
 * marker's staged hash still identifies the restored content after the real boot opens it.
 */
function normalizeSqliteWalHeader(chunk: Uint8Array): Uint8Array {
	const copy = new Uint8Array(chunk);
	if (copy.byteLength >= SQLITE_HEADER_BYTES && SQLITE_MAGIC.every((byte, index) => copy[index] === byte)) {
		copy[18] = 0;
		copy[19] = 0;
		copy.fill(0, 24, 28);
		copy.fill(0, 92, 96);
	}

	return copy;
}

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
	return await streamHash(path, readTimeoutMs, false);
}

/** Hash for comparing a restored SQLite file with the staged snapshot despite the WAL header rewrite. */
export async function hashSqliteContentFile(
	path: string,
	readTimeoutMs: number = FS_STAT_TIMEOUT_MS,
): Promise<{ sha256: string; sizeBytes: number }> {
	return await streamHash(path, readTimeoutMs, true);
}

async function streamHash(path: string, readTimeoutMs: number, ignoreWalHeader: boolean): Promise<{ sha256: string; sizeBytes: number }> {
	const hasher = createHash("sha256");
	const reader = Bun.file(path).stream().getReader();
	const yieldLoop = createLoopYielder(BACKUP_HASH_SLICE_MS, { primitive: "turn" });
	let sizeBytes = 0;

	for (;;) {
		let result: Awaited<ReturnType<typeof reader.read>>;
		try {
			result = await withTimeout(reader.read(), readTimeoutMs, `hash backup ${path}`);
		} catch (error) {
			detachCatching(reader.cancel());
			throw error;
		}
		const { done, value } = result;
		if (done) break;

		const chunk = ignoreWalHeader && sizeBytes === 0 ? normalizeSqliteWalHeader(value) : value;
		sizeBytes += value.byteLength;
		hasher.update(chunk);
		const handedBack = yieldLoop();
		if (handedBack) await handedBack;
	}

	return { sha256: hasher.digest("hex"), sizeBytes };
}
