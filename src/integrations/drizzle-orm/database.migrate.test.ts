import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { DatabaseFactory } from "./database.factory";

const root = mkdtempSync(join(tmpdir(), "reelvault-migrate-"));
const migrationsFolder = join(root, "migrations");
const created: DatabaseFactory[] = [];

/** Two migrations: the second rebuilds `parents` the way released rebuild migrations do. */
const FIXTURE_MIGRATIONS: Record<string, string> = {
	"20260101000000_create_parents": [
		"CREATE TABLE `parents` (`id` text PRIMARY KEY NOT NULL, `label` text NOT NULL);",
		"--> statement-breakpoint",
		"CREATE TABLE `children` (`id` text PRIMARY KEY NOT NULL, `parent_id` text NOT NULL REFERENCES `parents`(`id`) ON DELETE cascade);",
		"--> statement-breakpoint",
		"INSERT INTO `parents` (`id`, `label`) VALUES ('parent-1', 'kept');",
		"--> statement-breakpoint",
		"INSERT INTO `children` (`id`, `parent_id`) VALUES ('child-1', 'parent-1');",
	].join("\n"),
	"20260102000000_rebuild_parents": [
		"PRAGMA foreign_keys=OFF;",
		"--> statement-breakpoint",
		"CREATE TABLE `parents_next` (`id` text PRIMARY KEY NOT NULL, `label` text NOT NULL);",
		"--> statement-breakpoint",
		"INSERT INTO `parents_next` SELECT `id`, `label` FROM `parents`;",
		"--> statement-breakpoint",
		"DROP TABLE `parents`;",
		"--> statement-breakpoint",
		"ALTER TABLE `parents_next` RENAME TO `parents`;",
		"--> statement-breakpoint",
		"PRAGMA foreign_keys=ON;",
	].join("\n"),
};

beforeAll(() => {
	for (const [name, sql] of Object.entries(FIXTURE_MIGRATIONS)) {
		mkdirSync(join(migrationsFolder, name), { recursive: true });
		writeFileSync(join(migrationsFolder, name, "migration.sql"), sql);
	}
});

afterAll(() => {
	for (const factory of created) factory.shutdown();

	removeTreeSync(root);
});

function migratedFactory(name: string): DatabaseFactory {
	const factory = new DatabaseFactory(join(root, `${name}.sqlite`));
	created.push(factory);
	factory.migrate(migrationsFolder);

	return factory;
}

describe("DatabaseFactory.migrate", () => {
	test("keeps child rows when a later migration rebuilds their parent table", () => {
		const factory = migratedFactory("rebuild-keeps-children");

		const children = factory.sqlite.query("SELECT id, parent_id AS parentId FROM children").all();

		expect(children).toEqual([{ id: "child-1", parentId: "parent-1" }]);
	});

	test("turns foreign keys back on after the migrations ran", () => {
		const factory = migratedFactory("foreign-keys-restored");

		expect(factory.sqlite.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
	});

	test("re-applying the real migrations keeps the library scan-timeout column", () => {
		const factory = new DatabaseFactory(join(root, "scan-timeout.sqlite"));
		created.push(factory);
		const first = factory.migrate();
		expect(factory.migrate().applied).toBe(first.applied);

		factory.sqlite.run(
			"INSERT INTO `libraries` (`id`, `name`, `type`, `created_at`, `updated_at`) VALUES ('library-1', 'Movies', 'movies', 0, 0)",
		);
		factory.sqlite.run("UPDATE `libraries` SET `scan_timeout_minutes` = 30 WHERE `id` = 'library-1'");

		expect(factory.sqlite.query("SELECT scan_timeout_minutes AS scanTimeoutMinutes FROM libraries WHERE id = 'library-1'").get()).toEqual({
			scanTimeoutMinutes: 30,
		});
	});

	test("upgrades a legacy v0 migrations journal instead of failing the boot pre-checks", () => {
		const factory = migratedFactory("legacy-journal");
		// The pre-v1 drizzle journal a 2023 database carries: no `name`/`applied_at`.
		const rows = factory.sqlite.query("SELECT id, hash, created_at FROM __drizzle_migrations ORDER BY id").all() as Array<{
			id: number;
			hash: string;
			created_at: number;
		}>;
		factory.sqlite.run("DROP TABLE __drizzle_migrations");
		factory.sqlite.run("CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric)");
		for (const row of rows) {
			factory.sqlite.run("INSERT INTO __drizzle_migrations (id, hash, created_at) VALUES (?, ?, ?)", [row.id, row.hash, row.created_at]);
		}

		// The boot pre-checks read a legacy journal as "no tags" instead of throwing.
		expect(factory.getAppliedMigrationTags()).toEqual([]);
		factory.assertSchemaCompatible(migrationsFolder);

		// The migrator upgrades the journal in place and applies no migration twice.
		const reapplied = factory.migrate(migrationsFolder);

		expect(reapplied.applied).toBe(rows.length);
		const columns = (
			factory.sqlite.query("SELECT name FROM pragma_table_info('__drizzle_migrations')").all() as Array<{ name: string }>
		).map((column) => column.name);
		expect(columns).toEqual(["id", "hash", "created_at", "name", "applied_at"]);
		expect(factory.getAppliedMigrationTags()).toEqual(Object.keys(FIXTURE_MIGRATIONS).toSorted());
	});
});
