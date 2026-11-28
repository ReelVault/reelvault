import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIGRATIONS_DIR } from "@/integrations/drizzle-orm/constants/migrations.constants";
import { DatabaseFactory, MIGRATIONS_TABLE_NAME } from "@/integrations/drizzle-orm/database.factory";
import { removeTreeSync } from "@/utils/directory.utils";
import { DomainError } from "@/utils/domain.errors";
import { type MethodStub, stubMethod } from "../../../tests/helpers/method-stub.helper";
import { inspectBackupManifest } from "./backup-manifest.utils";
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

		expect(caught).toBeInstanceOf(DomainError);
		expect(caught).toMatchObject({ category: "internal", code: "database.backup_failed" });
		expect(factory.sqlite.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(MIGRATIONS_TABLE_NAME)).toBeNull();
		expect(sqliteFiles(backupsDir)).toEqual([]);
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
