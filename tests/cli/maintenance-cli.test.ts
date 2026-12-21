import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTreeSync } from "@/utils/filesystem/directory.utils";

/**
 * The maintenance commands run as separate processes on the machine that holds the data, so they are
 * exercised the same way: each runs against its own empty data directory.
 */

const REPO_ROOT = join(import.meta.dir, "..", "..");
/** The retention-tracked backup name `databaseBackupService` writes; `manual-*` is outside it. */
const RETAINED_BACKUP_NAME = /^reelvault_backup_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}\.sqlite$/;
const dataRoots: string[] = [];

afterAll(() => {
	for (const dir of dataRoots.splice(0)) removeTreeSync(dir);
});

async function runScript(args: string[], existingRoot?: string): Promise<{ exitCode: number; output: string }> {
	const dataRoot = existingRoot ?? mkdtempSync(join(tmpdir(), "rv-cli-"));
	dataRoots.push(dataRoot);
	const proc = Bun.spawn(["bun", "run", ...args], {
		cwd: REPO_ROOT,
		env: { ...process.env, ROOT_DIR: dataRoot, DB_FILE_NAME: "cli.sqlite" },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);

	return { exitCode: await proc.exited, output: `${stdout}${stderr}` };
}

describe("maintenance commands", () => {
	test("db:check passes on a sound database", async () => {
		const result = await runScript(["scripts/admin/database.script.ts", "check"]);

		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("integrity check passed");
	});

	test("db:check still fails when metadata exists without the denormalization columns", async () => {
		const dataRoot = mkdtempSync(join(tmpdir(), "rv-cli-partial-"));
		const db = new Database(join(dataRoot, "cli.sqlite"));
		db.run("CREATE TABLE metadata (id TEXT PRIMARY KEY)");
		db.close();

		const result = await runScript(["scripts/admin/database.script.ts", "check"], dataRoot);

		expect(result.exitCode).toBe(1);
	});

	test("reset-password refuses an address that has no account", async () => {
		const result = await runScript(["scripts/admin/reset-password.script.ts", "nobody@example.test"]);

		expect(result.exitCode).toBe(1);
		expect(result.output).toContain("User not found: nobody@example.test");
	});

	test("reset-password warns when --password exposes the password in process arguments", async () => {
		const result = await runScript(["scripts/admin/reset-password.script.ts", "nobody@example.test", "--password", "visible-pass"]);

		expect(result.exitCode).toBe(1);
		expect(result.output).toContain("--password is visible in process listings");
	});

	test("reset-password without an email prints the usage and fails", async () => {
		const result = await runScript(["scripts/admin/reset-password.script.ts"]);

		expect(result.exitCode).toBe(1);
		expect(result.output).toContain("Usage: bun run admin:reset-password <email>");
	});

	test("doctor lists each check and exits non-zero only when a check fails", async () => {
		const result = await runScript(["scripts/admin/doctor.script.ts"]);

		for (const check of ["bun", "ffmpeg", "ffprobe", "data directory", "disk space", "database", "paths", "web UI"]) {
			expect(result.output).toContain(check);
		}
		expect(result.exitCode).toBe(result.output.includes("✖") ? 1 : 0);
	});

	test("doctor warns about stale stored data paths without rewriting them", async () => {
		const dataRoot = mkdtempSync(join(tmpdir(), "rv-cli-stale-path-"));
		const migrated = await runScript(["scripts/admin/database.script.ts", "migrate"], dataRoot);
		expect(migrated.exitCode).toBe(0);
		const stalePath = join(dataRoot, "..", "old-install-backups");
		const db = new Database(join(dataRoot, "cli.sqlite"));
		try {
			db.run("INSERT INTO system_settings (key, value, last_modified_by, created_at, updated_at) VALUES (?, ?, NULL, ?, ?)", [
				"paths.backups",
				stalePath,
				1,
				1,
			]);
		} finally {
			db.close();
		}

		const result = await runScript(["scripts/admin/doctor.script.ts"], dataRoot);

		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("! paths");
		expect(result.output).toContain(stalePath);
		expect(result.output).toContain("was not changed");
		const checkDb = new Database(join(dataRoot, "cli.sqlite"), { readonly: true });
		try {
			const row = checkDb.query<{ value: string }, []>("SELECT value FROM system_settings WHERE key = 'paths.backups'").get();
			expect(row?.value).toBe(stalePath);
		} finally {
			checkDb.close();
		}
	});

	test("trickplay recovery without a backup refuses and reports the directories unmapped", async () => {
		const result = await runScript(["scripts/admin/trickplay-storage.script.ts", "recover"]);

		expect(result.exitCode).toBe(1);
		expect(result.output).toContain('"fromBackup": null');
		expect(result.output).toContain("Recovery needs --from-backup=<path>");
	});

	test("trickplay recovery with a missing backup file fails", async () => {
		const result = await runScript([
			"scripts/admin/trickplay-storage.script.ts",
			"recover",
			"--from-backup=missing-previous-database.sqlite",
		]);

		expect(result.exitCode).toBe(1);
		expect(result.output).toContain("Backup database not found");
	});

	test("subtitle cache orphans default to a dry run", async () => {
		const result = await runScript(["scripts/admin/subtitle-cache.script.ts", "orphans"]);

		expect(result.exitCode).toBe(0);
		expect(result.output).toContain('"deletedCount": 0');
		expect(result.output).toContain('"orphanCandidates": []');
	});
});

describe("backup commands", () => {
	test("db:backup writes a snapshot file that opens as SQLite and passes its integrity check", async () => {
		const target = join(mkdtempSync(join(tmpdir(), "rv-cli-target-")), "snapshot.sqlite");
		dataRoots.push(join(target, ".."));
		const result = await runScript(["scripts/admin/database.script.ts", "backup", target]);

		expect(result.exitCode).toBe(0);
		const snapshot = new Database(target, { readonly: true });
		try {
			expect(snapshot.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
		} finally {
			snapshot.close();
		}
	});

	test("db:backup without a target uses the server backup path: numbered name, manifest, owner-only", async () => {
		const dataRoot = mkdtempSync(join(tmpdir(), "rv-cli-default-backup-"));
		// The default path verifies the snapshot, so the database must be a real migrated one.
		const migrated = await runScript(["scripts/admin/database.script.ts", "migrate"], dataRoot);
		expect(migrated.exitCode).toBe(0);
		const result = await runScript(["scripts/admin/database.script.ts", "backup"], dataRoot);

		expect(result.exitCode).toBe(0);
		const backupsDir = join(dataRoot, "backups");
		const names = readdirSync(backupsDir);
		const backupName = names.find((name) => RETAINED_BACKUP_NAME.test(name));
		if (!backupName) throw new Error(`No retention-tracked backup name among: ${names.join(", ")}`);
		expect(names).toContain(`${backupName}.manifest.json`);
		expect(statSync(join(backupsDir, backupName)).mode & 0o777).toBe(0o600);
	});

	test("db:backup without a target honors the stored backups folder", async () => {
		const dataRoot = mkdtempSync(join(tmpdir(), "rv-cli-stored-backup-"));
		const migrated = await runScript(["scripts/admin/database.script.ts", "migrate"], dataRoot);
		expect(migrated.exitCode).toBe(0);
		const configuredRoot = mkdtempSync(join(tmpdir(), "rv-cli-configured-"));
		dataRoots.push(configuredRoot);
		const configuredDir = join(configuredRoot, "backups");
		const settings = new Database(join(dataRoot, "cli.sqlite"));
		settings.run("INSERT INTO system_settings (key, value, created_at, updated_at) VALUES (?, ?, unixepoch(), unixepoch())", [
			"paths.backups",
			configuredDir,
		]);
		settings.close();

		const result = await runScript(["scripts/admin/database.script.ts", "backup"], dataRoot);

		expect(result.exitCode).toBe(0);
		expect(readdirSync(configuredDir).some((name) => RETAINED_BACKUP_NAME.test(name))).toBe(true);
	});
});
