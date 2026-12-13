import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { hashBackupFile } from "./backup-file-hash.utils";

test("returns the whole-file digest and byte count for a multi-chunk backup", async () => {
	const root = mkdtempSync(join(tmpdir(), "rv-backup-hash-"));
	try {
		// 5 MiB of one repeated byte spans many stream chunks; the digest is
		// the SHA-256 of those exact bytes, pinned as a literal.
		const content = new Uint8Array(5_242_880).fill(97);
		const path = join(root, "backup.sqlite");
		await writeFile(path, content);

		const result = await hashBackupFile(path);

		expect(result.sha256).toBe("a29968fad2e782aa9f2040a35f05adb97ed8979eb1f572c8c8ea78637e275f3c");
		expect(result.sizeBytes).toBe(5_242_880);
	} finally {
		removeTreeSync(root);
	}
});
