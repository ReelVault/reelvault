import { createLoopYielder } from "@/utils/async/event-loop.utils";
import { createHash } from "@/utils/crypto/crypto.utils";

/** Work between event-loop hand-backs while hashing, so a large backup cannot hold the loop between stream chunks. */
const BACKUP_HASH_SLICE_MS = 2;

/** Streams a backup through SHA-256, counting the bytes actually read. */
export async function hashBackupFile(path: string): Promise<{ sha256: string; sizeBytes: number }> {
	const hasher = createHash("sha256");
	const reader = Bun.file(path).stream().getReader();
	const yieldLoop = createLoopYielder(BACKUP_HASH_SLICE_MS, { primitive: "turn" });
	let sizeBytes = 0;

	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;

		sizeBytes += value.byteLength;
		hasher.update(value);
		const handedBack = yieldLoop();
		if (handedBack) await handedBack;
	}

	return { sha256: hasher.digest("hex"), sizeBytes };
}
