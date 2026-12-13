import { FS_STAT_TIMEOUT_MS } from "@/config/server/server.constants";
import { createLoopYielder } from "@/utils/async/event-loop.utils";
import { detachCatching, withTimeout } from "@/utils/async/promise.utils";
import { createHash } from "@/utils/crypto/crypto.utils";

/** Work between event-loop hand-backs while hashing, so a large backup cannot hold the loop between stream chunks. */
const BACKUP_HASH_SLICE_MS = 2;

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

		sizeBytes += value.byteLength;
		hasher.update(value);
		const handedBack = yieldLoop();
		if (handedBack) await handedBack;
	}

	return { sha256: hasher.digest("hex"), sizeBytes };
}
