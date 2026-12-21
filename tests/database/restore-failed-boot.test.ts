import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTreeSync } from "@/utils/filesystem/directory.utils";

/**
 * Boots the real server entry on a restored database whose schema is newer than
 * this build: the migration must fail, and the boot log must name the pre-restore
 * backup so an operator can go back. The process exits before it ever listens.
 */
const REPO_ROOT = join(import.meta.dir, "..", "..");
const roots: string[] = [];

afterAll(() => {
	for (const dir of roots.splice(0)) removeTreeSync(dir);
});

test("a restored database with a newer schema fails boot naming the pre-restore backup", async () => {
	const root = mkdtempSync(join(tmpdir(), "rv-restore-boot-"));
	roots.push(root);
	const dbPath = join(root, "reelvault.sqlite");
	const preRestoreBackup = "reelvault_backup_pre-restore-test.sqlite";
	const db = new Database(dbPath);
	try {
		db.run(
			"CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric, name text, applied_at TEXT)",
		);
		db.run("INSERT INTO __drizzle_migrations (hash, created_at, name) VALUES (?, ?, ?)", [
			"synthetic-future-hash",
			4102444800000,
			"20991231235999_future_release",
		]);
	} finally {
		db.close();
	}
	await Bun.write(
		join(root, "database-restore.marker.json"),
		`${JSON.stringify({
			fileName: "nightly.sqlite",
			actorUserId: "admin-1",
			operationId: "11111111-1111-4111-8111-111111111111",
			outcome: "completed",
			path: dbPath,
			preRestoreBackup,
		})}\n`,
	);

	const proc = Bun.spawn([process.execPath, "--no-env-file", "src/index.ts"], {
		cwd: REPO_ROOT,
		env: {
			...process.env,
			NODE_ENV: "production",
			REELVAULT_TEST_MODE: "false",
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
	expect(output).toContain("database.schema_newer");
	expect(output).toContain(preRestoreBackup);
});
