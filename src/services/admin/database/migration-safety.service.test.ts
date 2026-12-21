import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MIGRATIONS_DIR } from "@/integrations/drizzle-orm/constants/migrations.constants";
import { DatabaseFactory, MIGRATIONS_TABLE_NAME } from "@/integrations/drizzle-orm/database.factory";
import { DomainError } from "@/utils/errors/domain.errors";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { backupManifestPath, inspectBackupManifest } from "./backup-manifest.utils";
import { migrateWithBackup } from "./migration-safety.service";

const root = mkdtempSync(join(tmpdir(), "reelvault-migrate-backup-"));
const created: DatabaseFactory[] = [];
const activeStubs: MethodStub[] = [];

function createCase(name: string): { factory: DatabaseFactory; backupsDir: string } {
	const factory = new DatabaseFactory(join(root, `${name}.sqlite`));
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
});
