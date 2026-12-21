import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTreeSync } from "@/utils/filesystem/directory.utils";

/**
 * Boots the real server entry with a data directory that holds ReelVault data
 * but no database (a detached disk or a bad mount): it must refuse loudly
 * instead of starting a fresh install over the old data.
 */
const REPO_ROOT = join(import.meta.dir, "..", "..");
const roots: string[] = [];

afterAll(() => {
	for (const dir of roots.splice(0)) removeTreeSync(dir);
});

test("refuses to start a fresh install over a data directory whose database is missing", async () => {
	const root = mkdtempSync(join(tmpdir(), "rv-missing-db-boot-"));
	roots.push(root);
	mkdirSync(join(root, "images"));
	const dbPath = join(root, "reelvault.sqlite");

	const proc = Bun.spawn([process.execPath, "--no-env-file", "src/index.ts"], {
		cwd: REPO_ROOT,
		env: {
			...Bun.env,
			NODE_ENV: "production",
			ROOT_DIR: root,
			DB_FILE_NAME: "reelvault.sqlite",
			SETUP_TOKEN_ENABLED: "false",
			BETTER_AUTH_SECRET: "boot-test-secret-with-at-least-32-chars",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	const output = `${stdout}${stderr}`;

	expect(await proc.exited).toBe(1);
	expect(output).toContain("already contains ReelVault data (images)");
	expect(output).toContain("db:restore");
	// The guard runs before the connection: no empty database may be left behind.
	expect(existsSync(dbPath)).toBe(false);
});
