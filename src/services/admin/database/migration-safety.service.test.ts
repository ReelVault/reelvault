import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MIGRATIONS_DIR } from "@/integrations/drizzle-orm/constants/migrations.constants";
import { minimumBackupFreeBytes } from "@/integrations/drizzle-orm/database-maintenance.manager";
import { DatabaseFactory, type DatabaseFactoryOptions, MIGRATIONS_TABLE_NAME } from "@/integrations/drizzle-orm/database.factory";
import { DomainError } from "@/utils/errors/domain.errors";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { backupManifestPath, inspectBackupManifest } from "./backup-manifest.utils";
import { createPreDataMigrationBackup, migrateWithBackup } from "./migration-safety.service";

const root = mkdtempSync(join(tmpdir(), "reelvault-migrate-backup-"));
const created: DatabaseFactory[] = [];
const activeStubs: MethodStub[] = [];

function createCase(name: string, options: DatabaseFactoryOptions = {}): { factory: DatabaseFactory; backupsDir: string } {
	const factory = new DatabaseFactory(join(root, `${name}.sqlite`), options);
	created.push(factory);

	return { factory, backupsDir: join(root, `${name}-backups`) };
}

function sqliteFiles(dir: string): string[] {
	try {
		return readdirSync(dir).filter((name) => name.endsWith(".sqlite"));
	} catch {
		return [];
	}
}

function knownTagCount(): number {
	return readdirSync(MIGRATIONS_DIR, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length;
}

afterAll(() => {
	for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
	for (const factory of created) factory.shutdown();
	removeTreeSync(root);
});

describe("pre-migration backup", () => {
	test("backs up the current schema before applying a pending migration", async () => {
		const { factory, backupsDir } = createCase("pending");

		const { backupPath, applied } = await migrateWithBackup({ factory, backupsDir });

		expect(backupPath?.startsWith(join(backupsDir, "pre-migration-"))).toBe(true);
		expect(backupPath?.endsWith(".sqlite")).toBe(true);
		const backup = new Database(backupPath!, { readonly: true });
		try {
			expect(backup.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(MIGRATIONS_TABLE_NAME)).toBeNull();
		} finally {
			backup.close();
		}
		const inspection = await inspectBackupManifest(backupPath!);
		expect(inspection.status).toBe("valid");
		expect(inspection.manifest?.migrationTags).toEqual([]);
		expect(applied).toBe(knownTagCount());
		// A snapshot is a full database copy: file, manifest and folder are owner-only.
		expect(statSync(backupPath!).mode & 0o777).toBe(0o600);
		expect(statSync(backupManifestPath(backupPath!)).mode & 0o777).toBe(0o600);
		expect(statSync(backupsDir).mode & 0o777).toBe(0o700);
	});

	test("refuses to migrate when the pre-migration snapshot fails the SQLite quick check", async () => {
		const { factory, backupsDir } = createCase("snapshot-check-failure");
		activeStubs.push(stubMethod(factory, "verifyBackup", () => Promise.resolve(false)));

		let caught: unknown;
		try {
			await migrateWithBackup({ factory, backupsDir });
		} catch (error) {
			caught = error;
		}

		expect(caught).toMatchObject({ category: "internal", code: "database.backup_failed", params: { check: "quick_check" } });
		expect(factory.sqlite.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(MIGRATIONS_TABLE_NAME)).toBeNull();
		expect(sqliteFiles(backupsDir)).toEqual([]);
	});

	test("refuses to migrate when the pre-migration backup fails", async () => {
		const { factory, backupsDir } = createCase("backup-failure");
		activeStubs.push(
			stubMethod(factory, "backup", () => Promise.reject(new DomainError("internal", "disk full", { code: "database.backup_failed" }))),
		);

		let caught: unknown;
		try {
			await migrateWithBackup({ factory, backupsDir });
		} catch (error) {
			caught = error;
		}

		expect(caught).toMatchObject({ category: "internal", code: "database.backup_failed" });
		expect(factory.sqlite.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(MIGRATIONS_TABLE_NAME)).toBeNull();
		expect(sqliteFiles(backupsDir)).toEqual([]);
	});

	test("uses the stored backups folder for the pre-migration snapshot", async () => {
		const { factory } = createCase("stored-backups");
		const storedBackupsDir = join(root, "stored-backups");
		// The schema from before `last_modified_by` existed: the settings cache has not
		// loaded yet when the backup is written, so only the original columns are read.
		factory.sqlite.run(
			"CREATE TABLE system_settings (key text PRIMARY KEY, value text NOT NULL, created_at integer NOT NULL, updated_at integer NOT NULL)",
		);
		factory.sqlite.run("INSERT INTO system_settings (key, value, created_at, updated_at) VALUES (?, ?, ?, ?)", [
			"paths.backups",
			storedBackupsDir,
			Date.now(),
			Date.now(),
		]);
		// Force the pending-migration path without rebuilding every prior schema version.
		activeStubs.push(stubMethod(factory, "getMigrationStatus", () => ({ tags: ["pending"], applied: 0 })));
		activeStubs.push(stubMethod(factory, "migrate", () => ({ applied: 1 })));

		const { backupPath } = await migrateWithBackup({ factory });

		expect(backupPath?.startsWith(join(storedBackupsDir, "pre-migration-"))).toBe(true);
		expect(sqliteFiles(storedBackupsDir)).toHaveLength(1);
	});

	test("creates no backup when no migration is pending", async () => {
		const { factory, backupsDir } = createCase("clean");
		factory.migrate();

		const { backupPath, applied } = await migrateWithBackup({ factory, backupsDir });

		expect(backupPath).toBeNull();
		expect(applied).toBe(knownTagCount());
		expect(sqliteFiles(backupsDir)).toEqual([]);
	});

	test("reuses one snapshot across a failing-migration restart loop instead of copying the database every boot", async () => {
		const { factory, backupsDir } = createCase("crash-loop");
		activeStubs.push(
			stubMethod(factory, "migrate", () => {
				throw new DomainError("internal", "migration failed", { code: "database.backup_failed" });
			}),
		);

		for (let boot = 0; boot < 3; boot++) {
			await expect(migrateWithBackup({ factory, backupsDir })).rejects.toMatchObject({ code: "database.backup_failed" });
		}

		expect(sqliteFiles(backupsDir)).toHaveLength(1);
	});

	test("prunes old pre-migration snapshots to the stored retention count", async () => {
		const { factory, backupsDir } = createCase("snapshot-retention");
		mkdirSync(backupsDir, { recursive: true });
		// Snapshots from earlier boots with other schema states: no manifest, so never reused.
		for (const stamp of ["2020-01-01T00-00-00.000Z", "2020-01-02T00-00-00.000Z", "2020-01-03T00-00-00.000Z"]) {
			writeFileSync(join(backupsDir, `pre-migration-${stamp}.sqlite`), "");
		}
		// The settings cache is not loaded yet at migration time: the stored value is read from the DB directly.
		factory.sqlite.run(
			"CREATE TABLE system_settings (key text PRIMARY KEY, value text NOT NULL, created_at integer NOT NULL, updated_at integer NOT NULL)",
		);
		factory.sqlite.run("INSERT INTO system_settings (key, value, created_at, updated_at) VALUES (?, '2', 0, 0)", [
			"system.database.backupRetentionCount",
		]);
		activeStubs.push(stubMethod(factory, "migrate", () => ({ applied: 1 })));
		const backupPath = (await migrateWithBackup({ factory, backupsDir })).backupPath;

		// The two newest survive: the snapshot just taken and the newest old one.
		const kept = sqliteFiles(backupsDir).toSorted();
		expect(kept).toHaveLength(2);
		expect(kept).toContain("pre-migration-2020-01-03T00-00-00.000Z.sqlite");
		expect(kept).toContain(backupPath!.slice(backupsDir.length + 1));
	});

	test("does not reuse a snapshot taken by another server version", async () => {
		const { factory, backupsDir } = createCase("reuse-version");
		activeStubs.push(stubMethod(factory, "getMigrationStatus", () => ({ tags: ["pending"], applied: 0 })));
		activeStubs.push(stubMethod(factory, "migrate", () => ({ applied: 1 })));
		const first = (await migrateWithBackup({ factory, backupsDir })).backupPath!;
		// A later release can add a data migration without a schema change; an older snapshot must not be reused.
		const manifest = JSON.parse(readFileSync(backupManifestPath(first), "utf8")) as { serverVersion: string };
		manifest.serverVersion = "0.0.0-other";
		writeFileSync(backupManifestPath(first), JSON.stringify(manifest));

		await migrateWithBackup({ factory, backupsDir });

		expect(sqliteFiles(backupsDir)).toHaveLength(2);
	});

	test("does not reuse a snapshot whose bytes no longer match its manifest", async () => {
		const { factory, backupsDir } = createCase("reuse-bitrot");
		activeStubs.push(stubMethod(factory, "getMigrationStatus", () => ({ tags: ["pending"], applied: 0 })));
		activeStubs.push(stubMethod(factory, "migrate", () => ({ applied: 1 })));
		const first = (await migrateWithBackup({ factory, backupsDir })).backupPath!;
		// Same size, different bytes: the cheap manifest summary still accepts it, the checksum does not.
		const bytes = readFileSync(first);
		const lastIndex = bytes.length - 1;
		bytes[lastIndex] = (bytes[lastIndex] ?? 0) ^ 0xff;
		writeFileSync(first, bytes);

		await migrateWithBackup({ factory, backupsDir });

		expect(sqliteFiles(backupsDir)).toHaveLength(2);
	});

	test("reserves migration WAL headroom for the pre-migration snapshot but not the data-migration one", async () => {
		let freeBytes = 0;
		const { factory, backupsDir } = createCase("wal-headroom", { readFreeBytes: () => Promise.resolve(freeBytes) });
		factory.sqlite.run("CREATE TABLE probe (id INTEGER PRIMARY KEY, value TEXT NOT NULL)");
		factory.sqlite.run("PRAGMA wal_checkpoint(TRUNCATE)");
		freeBytes = minimumBackupFreeBytes(statSync(join(root, "wal-headroom.sqlite")).size);

		// The snapshot alone fits, but the schema migration after it needs room for its WAL.
		await expect(migrateWithBackup({ factory, backupsDir })).rejects.toMatchObject({
			code: "database.backup_failed",
			params: { reason: "insufficient_disk_space" },
		});
		expect(sqliteFiles(backupsDir)).toEqual([]);
		// A data migration commits batch by batch: no WAL reserve, the same free space is enough.
		const dataSnapshot = await createPreDataMigrationBackup({ factory, backupsDir });
		expect(dataSnapshot.startsWith(join(backupsDir, "pre-data-migration-"))).toBe(true);
	});
});
