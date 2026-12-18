import { createLoopYielder } from "@/utils/async/event-loop.utils";
import { detachCatching, withTimeout } from "@/utils/async/promise.utils";
import { createHash } from "@/utils/crypto/crypto.utils";

/** Work between event-loop hand-backs while hashing, so a large backup cannot hold the loop between stream chunks. */
const HASH_SLICE_MS = 2;
/** SQLite header fields: magic at 0..15, format versions 18/19, change counter 24..27, version-valid-for 92..95. */
const SQLITE_MAGIC = new TextEncoder().encode("SQLite format 3\0");
const SQLITE_HEADER_BYTES = 100;

/**
 * Opening a rollback-journal snapshot and running `PRAGMA journal_mode = WAL` rewrites only
 * these header fields; the database pages stay byte-identical. Normalize them so a restore
 * marker's staged hash still identifies the restored content after the real boot opens it.
 */
export function normalizeSqliteWalHeader(chunk: Uint8Array): Uint8Array {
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
 * Streams a file through SHA-256, counting the bytes actually read. Each read
 * carries its own deadline (per chunk, not for the whole file, so a
 * slow-but-live large backup still hashes): a dead mount whose read never
 * returns times out instead of holding the caller forever, and the reader is
 * cancelled fire-and-forget, since the cancel itself may hang.
 * `normalizeFirstChunk` is for SQLite snapshots whose WAL header rewrite must be ignored.
 */
export async function hashFileStream(
	path: string,
	options: { readTimeoutMs: number; normalizeFirstChunk?: boolean | undefined },
): Promise<{ sha256: string; sizeBytes: number }> {
	const hasher = createHash("sha256");
	const reader = Bun.file(path).stream().getReader();
	const yieldLoop = createLoopYielder(HASH_SLICE_MS, { primitive: "turn" });
	let sizeBytes = 0;

	for (;;) {
		let result: Awaited<ReturnType<typeof reader.read>>;
		try {
			result = await withTimeout(reader.read(), options.readTimeoutMs, `hash file ${path}`);
		} catch (error) {
			detachCatching(reader.cancel());
			throw error;
		}
		const { done, value } = result;
		if (done) break;

		const chunk = options.normalizeFirstChunk === true && sizeBytes === 0 ? normalizeSqliteWalHeader(value) : value;
		sizeBytes += value.byteLength;
		hasher.update(chunk);
		const handedBack = yieldLoop();
		if (handedBack) await handedBack;
	}

	return { sha256: hasher.digest("hex"), sizeBytes };
}
