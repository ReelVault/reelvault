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

test("a backup whose bytes never arrive is refused at the read deadline instead of waiting forever", async () => {
	const root = mkdtempSync(join(tmpdir(), "rv-backup-hash-fifo-"));
	try {
		// A FIFO with no writer: the first read never returns a chunk, the
		// same shape as a dead mount holding one read open.
		const path = join(root, "backup.sqlite");
		await Bun.spawn(["mkfifo", path]).exited;

		await expect(hashBackupFile(path, 20)).rejects.toMatchObject({ name: "PromiseTimeoutError" });
	} finally {
		removeTreeSync(root);
	}
});
