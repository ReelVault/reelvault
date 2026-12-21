import { afterEach, beforeEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTreeSync } from "@/utils/filesystem/directory.utils";

/**
 * Gives every test in the calling file its own scratch directory, removed
 * automatically after the test. Call once at the top level of a test file.
 */
export function useTempDir(prefix = "reelvault-temp-"): () => string {
	let dir = "";

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), prefix));
	});

	afterEach(() => {
		if (dir) removeTreeSync(dir);
		dir = "";
	});

	return () => {
		if (!dir) throw new Error("The temp directory is only available inside a test");

		return dir;
	};
}
