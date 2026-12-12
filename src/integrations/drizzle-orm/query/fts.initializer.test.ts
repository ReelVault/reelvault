import type { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { DatabaseFactory } from "../database.factory";
import { ensureFtsObjects } from "./fts.initializer";

const root = mkdtempSync(join(tmpdir(), "reelvault-fts-initializer-"));
const created: DatabaseFactory[] = [];

afterAll(() => {
	for (const factory of created) factory.shutdown();
	removeTreeSync(root);
});

function migratedFactory(name: string): DatabaseFactory {
	const factory = new DatabaseFactory(join(root, `${name}.sqlite`));
	created.push(factory);
	factory.migrate();

	return factory;
}

function insertPerson(db: Database, id: string, name: string): void {
	db.run("INSERT INTO people (id, stable_key, name, created_at, updated_at) VALUES (?, ?, ?, 1, 1)", [id, id, name]);
}

function insertMetadata(db: Database, id: string, title: string, originalTitle: string): void {
	db.run(
		"INSERT INTO metadata (id, stable_key, title, original_title, type, release_date, created_at, updated_at) VALUES (?, ?, ?, ?, 'movie', '2020-01-01', 1, 1)",
		[id, id, title, originalTitle],
	);
}

describe("ensureFtsObjects", () => {
	test("a fresh migrate creates all three FTS tables and all nine triggers", () => {
		const factory = migratedFactory("fresh");

		const tables = factory.sqlite
			.query(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('metadata_fts', 'people_fts', 'metadata_title_trigram') ORDER BY name",
			)
			.all() as Array<{ name: string }>;
		const triggers = factory.sqlite.query("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all() as Array<{
			name: string;
		}>;

		expect(tables.map((table) => table.name)).toEqual(["metadata_fts", "metadata_title_trigram", "people_fts"]);
		expect(triggers.map((trigger) => trigger.name)).toEqual([
			"metadata_fts_delete",
			"metadata_fts_insert",
			"metadata_fts_update",
			"metadata_title_trigram_delete",
			"metadata_title_trigram_insert",
			"metadata_title_trigram_update",
			"people_fts_delete",
			"people_fts_insert",
			"people_fts_update",
		]);
	});

	test("restores people search content and maintenance after its triggers are dropped", () => {
		const factory = migratedFactory("people-rebuild");
		const db = factory.sqlite;
		insertPerson(db, "person-1", "Ada Original");

		for (const name of ["people_fts_insert", "people_fts_delete", "people_fts_update"]) db.run(`DROP TRIGGER ${name}`);
		db.run("UPDATE people SET name = 'Ada Changed' WHERE id = 'person-1'");
		insertPerson(db, "person-2", "Grace Example");

		ensureFtsObjects(db);

		const triggers = db
			.query(
				"SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN ('people_fts_insert', 'people_fts_delete', 'people_fts_update') ORDER BY name",
			)
			.all() as Array<{ name: string }>;
		const joined = db
			.query(
				"SELECT p.id AS id, p.name AS name, f.name AS ftsName, f.person_id AS personId FROM people p JOIN people_fts f ON f.rowid = p.rowid ORDER BY p.id",
			)
			.all();

		expect(triggers.map((trigger) => trigger.name)).toEqual(["people_fts_delete", "people_fts_insert", "people_fts_update"]);
		expect(joined).toEqual([
			{ id: "person-1", name: "Ada Changed", ftsName: "Ada Changed", personId: "person-1" },
			{ id: "person-2", name: "Grace Example", ftsName: "Grace Example", personId: "person-2" },
		]);

		insertPerson(db, "person-3", "Lin Example");
		db.run("UPDATE people SET name = 'Grace Changed' WHERE id = 'person-2'");
		db.run("DELETE FROM people WHERE id = 'person-1'");

		expect(
			db
				.query("SELECT p.id AS id, p.name AS name, f.name AS ftsName FROM people p JOIN people_fts f ON f.rowid = p.rowid ORDER BY p.id")
				.all(),
		).toEqual([
			{ id: "person-2", name: "Grace Changed", ftsName: "Grace Changed" },
			{ id: "person-3", name: "Lin Example", ftsName: "Lin Example" },
		]);
		expect(db.query("SELECT rowid FROM people_fts WHERE rowid NOT IN (SELECT rowid FROM people)").all()).toEqual([]);
	});
});

describe("ensureFtsObjects title indexes", () => {
	test("restores title search content and maintenance after its triggers are dropped", () => {
		const factory = migratedFactory("metadata-rebuild");
		const db = factory.sqlite;
		insertMetadata(db, "meta-1", "Star Harvest", "Star Original");

		for (const name of [
			"metadata_fts_insert",
			"metadata_fts_delete",
			"metadata_fts_update",
			"metadata_title_trigram_insert",
			"metadata_title_trigram_delete",
			"metadata_title_trigram_update",
		]) {
			db.run(`DROP TRIGGER ${name}`);
		}
		db.run("UPDATE metadata SET title = 'Moon Harvest', original_title = 'Moon Original' WHERE id = 'meta-1'");
		insertMetadata(db, "meta-2", "Second Film", "Second Original");

		ensureFtsObjects(db);

		const triggers = db
			.query(
				"SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN ('metadata_fts_insert', 'metadata_fts_delete', 'metadata_fts_update', 'metadata_title_trigram_insert', 'metadata_title_trigram_delete', 'metadata_title_trigram_update') ORDER BY name",
			)
			.all() as Array<{ name: string }>;
		const metadataJoined = db
			.query(
				"SELECT m.id AS id, m.title AS title, f.title AS ftsTitle, f.original_title AS ftsOriginal, f.metadata_id AS metadataId FROM metadata m JOIN metadata_fts f ON f.rowid = m.rowid ORDER BY m.id",
			)
			.all();
		const trigramJoined = db
			.query(
				"SELECT m.id AS id, m.title AS title, f.title AS ftsTitle, f.original_title AS ftsOriginal, f.metadata_id AS metadataId FROM metadata m JOIN metadata_title_trigram f ON f.rowid = m.rowid ORDER BY m.id",
			)
			.all();

		expect(triggers.map((trigger) => trigger.name)).toEqual([
			"metadata_fts_delete",
			"metadata_fts_insert",
			"metadata_fts_update",
			"metadata_title_trigram_delete",
			"metadata_title_trigram_insert",
			"metadata_title_trigram_update",
		]);
		expect(metadataJoined).toEqual([
			{ id: "meta-1", title: "Moon Harvest", ftsTitle: "Moon Harvest", ftsOriginal: "Moon Original", metadataId: "meta-1" },
			{ id: "meta-2", title: "Second Film", ftsTitle: "Second Film", ftsOriginal: "Second Original", metadataId: "meta-2" },
		]);
		expect(trigramJoined).toEqual([
			{ id: "meta-1", title: "Moon Harvest", ftsTitle: "Moon Harvest", ftsOriginal: "Moon Original", metadataId: "meta-1" },
			{ id: "meta-2", title: "Second Film", ftsTitle: "Second Film", ftsOriginal: "Second Original", metadataId: "meta-2" },
		]);

		db.run("UPDATE metadata SET title = 'Sun Harvest' WHERE id = 'meta-1'");
		insertMetadata(db, "meta-3", "Third Picture", "Third Original");
		db.run("DELETE FROM metadata WHERE id = 'meta-2'");

		expect(db.query("SELECT rowid, title, original_title, metadata_id FROM metadata_title_trigram ORDER BY rowid").all()).toEqual([
			{ rowid: 1, title: "Sun Harvest", original_title: "Moon Original", metadata_id: "meta-1" },
			{ rowid: 3, title: "Third Picture", original_title: "Third Original", metadata_id: "meta-3" },
		]);
	});
});

describe("ensureFtsObjects missing objects", () => {
	test("creates a missing people FTS table and rebuilds its content", () => {
		const factory = migratedFactory("missing-table");
		const db = factory.sqlite;
		insertPerson(db, "person-1", "Ada Example");

		db.run("DROP TABLE people_fts");

		ensureFtsObjects(db);

		expect(
			db.query("SELECT f.name AS ftsName, f.person_id AS personId FROM people p JOIN people_fts f ON f.rowid = p.rowid").all(),
		).toEqual([{ ftsName: "Ada Example", personId: "person-1" }]);
	});

	test("performs no writes on a second call after repairing dropped triggers", () => {
		const factory = migratedFactory("idempotent");
		const db = factory.sqlite;
		insertPerson(db, "person-1", "Ada Example");
		for (const name of ["people_fts_insert", "people_fts_delete", "people_fts_update"]) db.run(`DROP TRIGGER ${name}`);

		ensureFtsObjects(db);

		const countersBefore = {
			changes: (db.query("SELECT total_changes() AS changes").get() as { changes: number }).changes,
			schemaVersion: (db.query("PRAGMA schema_version").get() as { schema_version: number }).schema_version,
		};

		ensureFtsObjects(db);

		const countersAfter = {
			changes: (db.query("SELECT total_changes() AS changes").get() as { changes: number }).changes,
			schemaVersion: (db.query("PRAGMA schema_version").get() as { schema_version: number }).schema_version,
		};
		expect(countersAfter).toEqual(countersBefore);
		expect(db.query("SELECT name, person_id FROM people_fts").all()).toEqual([{ name: "Ada Example", person_id: "person-1" }]);
	});
});
