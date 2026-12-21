import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RESTORE_MARKER_FILE_NAME } from "@/integrations/drizzle-orm/restore-marker.recovery";
import { hashSqliteContentFile } from "@/services/admin/database/backup-file-hash.utils";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { acquireInstanceLock, INSTANCE_LOCK_FILE_NAME, releaseInstanceLock } from "@/utils/process/instance-lock.utils";

/** The CLI is the only adopted surface, so it is exercised as a separate process like the other admin commands. */
const REPO_ROOT = join(import.meta.dir, "..", "..");
const DB_FILE_NAME = "cli.sqlite";
const dataRoots: string[] = [];

afterAll(() => {
	for (const dir of dataRoots.splice(0)) removeTreeSync(dir);
});

function makeDataRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "rv-restore-cli-"));
	dataRoots.push(root);

	return root;
}

function writeBackup(path: string, value: string): void {
	const db = new Database(path);
	try {
		db.run("CREATE TABLE sentinel (id INTEGER PRIMARY KEY, value TEXT)");
		db.run("INSERT INTO sentinel (value) VALUES (?)", [value]);
	} finally {
		db.close();
	}
}

function sentinelValue(dbPath: string): string | undefined {
	const db = new Database(dbPath, { readonly: true });
	try {
		return db.query<{ value: string }, []>("SELECT value FROM sentinel").get()?.value;
	} finally {
		db.close();
	}
}

async function runScript(dataRoot: string, args: string[]): Promise<{ exitCode: number; output: string }> {
	const proc = Bun.spawn(["bun", "scripts/admin/database-restore.script.ts", ...args], {
		cwd: REPO_ROOT,
		env: { ...process.env, ROOT_DIR: dataRoot, DB_FILE_NAME },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);

	return { exitCode: await proc.exited, output: `${stdout}${stderr}` };
}

describe("database restore CLI", () => {
	test("refuses to run without a backup path", async () => {
		const result = await runScript(makeDataRoot(), []);

		expect(result.exitCode).toBe(1);
		expect(result.output).toContain("Usage: db:restore <backup.sqlite>");
	});

	test("replaces a corrupt database with the backup and keeps the old file beside it", async () => {
		const dataRoot = makeDataRoot();
		const backupPath = join(dataRoot, "backup.sqlite");
		writeBackup(backupPath, "restored");
		const livePath = join(dataRoot, DB_FILE_NAME);
		writeFileSync(livePath, "corrupt live database");

		const result = await runScript(dataRoot, [backupPath]);

		expect(result.exitCode).toBe(0);
		expect(sentinelValue(livePath)).toBe("restored");
		expect(readdirSync(dataRoot).some((name) => name.startsWith(`${DB_FILE_NAME}.pre-restore-`))).toBe(true);
	});

	test("refuses a file that is not a SQLite database and leaves the live database alone", async () => {
		const dataRoot = makeDataRoot();
		const livePath = join(dataRoot, DB_FILE_NAME);
		writeBackup(livePath, "live");
		const badPath = join(dataRoot, "bad.sqlite");
		writeFileSync(badPath, "not a backup");

		const result = await runScript(dataRoot, [badPath]);

		expect(result.exitCode).toBe(1);
		expect(result.output).toContain("quick check");
		expect(sentinelValue(livePath)).toBe("live");
	});

	test("refuses while a server instance holds the data directory", async () => {
		const dataRoot = makeDataRoot();
		const backupPath = join(dataRoot, "backup.sqlite");
		writeBackup(backupPath, "restored");
		const lockPath = join(dataRoot, INSTANCE_LOCK_FILE_NAME);
		acquireInstanceLock(lockPath);
		try {
			const result = await runScript(dataRoot, [backupPath]);

			expect(result.exitCode).toBe(1);
			expect(result.output).toContain("already holds the instance lock");
		} finally {
			releaseInstanceLock(lockPath);
		}
	});

	test("a pending swap is superseded so the next boot opens the restored database", async () => {
		const dataRoot = makeDataRoot();
		const livePath = join(dataRoot, DB_FILE_NAME);
		writeBackup(livePath, "live");
		// A swap an interrupted restore left pending: marker plus a staged copy matching its hash.
		const stagedPath = `${livePath}.restore`;
		writeBackup(stagedPath, "stale-pending");
		const markerPath = join(dataRoot, RESTORE_MARKER_FILE_NAME);
		writeFileSync(
			markerPath,
			`${JSON.stringify({
				fileName: "pending.sqlite",
				actorUserId: "admin-1",
				operationId: "11111111-1111-4111-8111-111111111111",
				outcome: "pending",
				path: livePath,
				preRestoreBackup: "pre-restore.sqlite",
				restoredSha256: (await hashSqliteContentFile(stagedPath)).sha256,
			})}\n`,
		);
		const backupPath = join(dataRoot, "backup.sqlite");
		writeBackup(backupPath, "restored");

		const result = await runScript(dataRoot, [backupPath]);

		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("superseded");
		expect(existsSync(markerPath)).toBe(false);
		expect(existsSync(stagedPath)).toBe(false);

		// The next boot is the real database module: it must open the CLI-restored database, never the stale staged copy.
		const boot = Bun.spawn(
			[
				process.execPath,
				"--no-env-file",
				"-e",
				'const { databaseFactory } = await import("./src/integrations/drizzle-orm/database.factory.ts"); const row = databaseFactory.sqlite.query("SELECT value FROM sentinel").get(); console.log(JSON.stringify(row)); databaseFactory.shutdown();',
			],
			{ cwd: REPO_ROOT, env: { ...process.env, ROOT_DIR: dataRoot, DB_FILE_NAME }, stdout: "pipe", stderr: "pipe" },
		);
		const [stdout, stderr] = await Promise.all([new Response(boot.stdout).text(), new Response(boot.stderr).text()]);
		const output = `${stdout}${stderr}`;

		expect(await boot.exited).toBe(0);
		expect(output).toContain('"restored"');
	});
});
