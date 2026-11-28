import { createHash } from "@/utils/crypto.utils";

/** Streams a backup through SHA-256, counting the bytes actually read. */
export async function hashBackupFile(path: string): Promise<{ sha256: string; sizeBytes: number }> {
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
