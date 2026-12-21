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

/** Recreates `people_fts` exactly as the frozen migration defined it: content-carrying, `person_id` column, `DELETE FROM` triggers. */
function createLegacyPeopleFts(db: Database): void {
	db.run("DROP TABLE IF EXISTS people_fts");
	db.run("CREATE VIRTUAL TABLE people_fts USING fts5(name, person_id UNINDEXED, tokenize = 'unicode61 remove_diacritics 2')");
	db.run("INSERT INTO people_fts (rowid, name, person_id) SELECT rowid, name, id FROM people");
	db.run(
		"CREATE TRIGGER people_fts_insert AFTER INSERT ON people BEGIN INSERT INTO people_fts (rowid, name, person_id) VALUES (new.rowid, new.name, new.id); END",
	);
	db.run("CREATE TRIGGER people_fts_delete AFTER DELETE ON people BEGIN DELETE FROM people_fts WHERE rowid = old.rowid; END");
	db.run(
		"CREATE TRIGGER people_fts_update AFTER UPDATE OF name ON people BEGIN DELETE FROM people_fts WHERE rowid = old.rowid; INSERT INTO people_fts (rowid, name, person_id) VALUES (new.rowid, new.name, new.id); END",
	);
}

function dropPeopleTriggers(db: Database): void {
	for (const name of ["people_fts_insert", "people_fts_delete", "people_fts_update"]) db.run(`DROP TRIGGER ${name}`);
}

const PARITY_FIRST_NAMES = [
	"Ada",
	"Grace",
	"René",
	"Zoë",
	"Björk",
	"José",
	"Łukasz",
	"Siobhán",
	"Mary-Kate",
	"Jean-Luc",
	"John",
	"Anna",
	"Maria",
	"Hans",
	"Fatima",
	"Kenji",
	"Priya",
	"Olga",
	"Carlos",
	"Anya",
	"Liam",
	"Noah",
	"Emma",
	"Olivia",
	"James",
	"Sophia",
	"Peter",
	"Lucia",
	"Omar",
	"Ingrid",
	"Tomas",
	"Yuki",
	"Lars",
	"Carmen",
] as const;
const PARITY_LAST_NAMES = [
	"Smith",
	"García",
	"Müller",
	"O'Neill",
	"van der Berg",
	"Kim",
	"Novak",
	"Haddad",
	"Ivanov",
	"Silva",
	"Moreau",
	"Rossi",
	"Kowalski",
	"Nagy",
	"Horvat",
	"Larsen",
	"Dubois",
	"Reyes",
	"Fischer",
	"Weber",
	"Costa",
	"Santos",
	"Park",
	"Tanaka",
	"Okafor",
	"Ali",
	"Hassan",
	"Petrov",
	"Lindqvist",
	"Bergström",
] as const;

function seededParityPeople(count: number): Array<{ id: string; name: string }> {
	let state = 987654321;
	const next = (): number => {
		state = (state * 1103515245 + 12345) & 0x7fffffff;
		return state;
	};
	const people: Array<{ id: string; name: string }> = [];
	for (let i = 0; i < count; i++) {
		const first = PARITY_FIRST_NAMES[next() % PARITY_FIRST_NAMES.length];
		const last = PARITY_LAST_NAMES[next() % PARITY_LAST_NAMES.length];
		const middle = i % 5 === 0 ? ` ${PARITY_FIRST_NAMES[next() % PARITY_FIRST_NAMES.length]}` : "";
		people.push({ id: `person-${i}`, name: `${first}${middle} ${last}` });
	}

	return people;
}

const TOKEN_SPLIT_RE = /[\s-]+/;
const WHITESPACE_SPLIT_RE = /\s+/;

function parityQueries(people: ReadonlyArray<{ name: string }>): string[] {
	const tokens = new Set<string>();
	for (const person of people) {
		for (const token of person.name.toLowerCase().split(TOKEN_SPLIT_RE)) tokens.add(token.replaceAll('"', ""));
	}

	const queries = new Set<string>();
	for (const token of tokens) {
		queries.add(`"${token}"*`);
		queries.add(`"${token.slice(0, 2)}"*`);
		queries.add(`"${token.slice(0, 3)}"*`);
	}
	for (const person of people.slice(0, 200)) {
		const parts = person.name.toLowerCase().split(WHITESPACE_SPLIT_RE);
		queries.add(`"${parts[0]}"* "${parts.at(-1)}"*`);
	}
	for (const edge of [
		'"rené"*',
		'"renee"*',
		'"zoë"*',
		'"zoe"*',
		'"björk"*',
		'"bjork"*',
		'"müller"*',
		'"muller"*',
		'"garcía"*',
		'"garcia"*',
		'"josé"*',
		'"jose"*',
		'"łukasz"*',
		'"lukasz"*',
		'"siobhán"*',
		'"siobhan"*',
		'"a"*',
		'"zzzqqq"*',
		'"o\'neill"*',
		'name : "smith"*',
		'"smith"* OR "garcia"*',
		'"smith"* NOT "maria"*',
		"NEAR(anna smith)",
		'"anna maria"*',
		'"mary kate"*',
		'"van der"*',
		'"jean luc"*',
	]) {
		queries.add(edge);
	}

	return [...queries];
}

interface PeopleFtsPage {
	total: number;
	rows: Array<{ id: string; score: number }>;
}

function peopleFtsPage(
	db: Database,
	table: "people_fts" | "people_fts_legacy",
	idColumn: "id" | "person_id",
	match: string,
): PeopleFtsPage {
	const total = (db.query(`SELECT count(*) AS total FROM ${table} WHERE ${table} MATCH ?`).get(match) as { total: number }).total;
	const rows = db
		.query(`SELECT ${idColumn} AS id, bm25(${table}, 1.0) AS score FROM ${table} WHERE ${table} MATCH ? ORDER BY score, rowid LIMIT 100`)
		.all(match) as PeopleFtsPage["rows"];

	return { total, rows };
}

function expectPeopleParity(db: Database, queries: readonly string[]): void {
	for (const match of queries) {
		expect(peopleFtsPage(db, "people_fts", "id", match)).toEqual(peopleFtsPage(db, "people_fts_legacy", "person_id", match));
	}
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
		// External content over `people` has no duplicate content shadow table.
		expect(factory.sqlite.query("SELECT name FROM sqlite_master WHERE name = 'people_fts_content'").all()).toEqual([]);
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
				"SELECT p.id AS id, p.name AS name, f.name AS ftsName, f.id AS personId FROM people p JOIN people_fts f ON f.rowid = p.rowid ORDER BY p.id",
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

		expect(db.query("SELECT f.name AS ftsName, f.id AS personId FROM people p JOIN people_fts f ON f.rowid = p.rowid").all()).toEqual([
			{ ftsName: "Ada Example", personId: "person-1" },
		]);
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
		expect(db.query("SELECT name, id FROM people_fts").all()).toEqual([{ name: "Ada Example", id: "person-1" }]);
	});
});

describe("ensureFtsObjects legacy people index conversion", () => {
	test("converts a legacy content-carrying people index without losing its people", () => {
		const factory = migratedFactory("legacy-conversion");
		const db = factory.sqlite;
		insertPerson(db, "person-1", "Ada Example");

		dropPeopleTriggers(db);
		createLegacyPeopleFts(db);
		insertPerson(db, "person-2", "Grace Example");
		expect(db.query("SELECT name FROM sqlite_master WHERE name = 'people_fts_content'").all()).toEqual([{ name: "people_fts_content" }]);

		ensureFtsObjects(db);

		expect(db.query("SELECT name FROM sqlite_master WHERE name = 'people_fts_content'").all()).toEqual([]);
		const definition = db.query("SELECT sql FROM sqlite_master WHERE name = 'people_fts'").get() as { sql: string };
		expect(definition.sql).toContain("content = 'people'");
		expect(definition.sql).not.toContain("person_id");
		const gracePage = peopleFtsPage(db, "people_fts", "id", '"grace"*');
		expect(gracePage.total).toBe(1);
		expect(gracePage.rows.map((row) => row.id)).toEqual(["person-2"]);
		expect(db.query("SELECT name, id FROM people_fts WHERE people_fts MATCH '\"example\"*' ORDER BY id").all()).toEqual([
			{ name: "Ada Example", id: "person-1" },
			{ name: "Grace Example", id: "person-2" },
		]);

		db.run("DELETE FROM people WHERE id = 'person-1'");
		db.run("UPDATE people SET name = 'Grace Changed' WHERE id = 'person-2'");
		expect(db.query("SELECT name, id FROM people_fts WHERE people_fts MATCH '\"ada\"*'").all()).toEqual([]);
		expect(db.query("SELECT name, id FROM people_fts WHERE people_fts MATCH '\"changed\"*'").all()).toEqual([
			{ name: "Grace Changed", id: "person-2" },
		]);
	});

	test("returns no hit for a person deleted while its maintenance triggers were dropped, after boot repair", () => {
		const factory = migratedFactory("orphan-repair");
		const db = factory.sqlite;
		insertPerson(db, "person-1", "Zxqwvbrt Dolor");
		insertPerson(db, "person-2", "Ada Example");

		dropPeopleTriggers(db);
		db.run("DELETE FROM people WHERE id = 'person-1'");

		ensureFtsObjects(db);

		expect(peopleFtsPage(db, "people_fts", "id", '"zxqwvbrt"*')).toEqual({ total: 0, rows: [] });
		expect(db.query("SELECT name, id FROM people_fts WHERE people_fts MATCH '\"ada\"*'").all()).toEqual([
			{ name: "Ada Example", id: "person-2" },
		]);

		insertPerson(db, "person-3", "Lin Example");
		expect(db.query("SELECT name, id FROM people_fts WHERE people_fts MATCH '\"lin\"*'").all()).toEqual([
			{ name: "Lin Example", id: "person-3" },
		]);
	});
});

describe("people_fts external-content search parity", () => {
	test("returns identical hits and bm25 scores as the legacy content index, before and after mutations", () => {
		const factory = migratedFactory("parity");
		const db = factory.sqlite;
		const people = seededParityPeople(720);
		db.run("BEGIN");
		for (const person of people) insertPerson(db, person.id, person.name);
		db.run("COMMIT");

		db.run("CREATE VIRTUAL TABLE people_fts_legacy USING fts5(name, person_id UNINDEXED, tokenize = 'unicode61 remove_diacritics 2')");
		db.run("INSERT INTO people_fts_legacy (rowid, name, person_id) SELECT rowid, name, id FROM people");
		db.run(
			"CREATE TRIGGER people_fts_legacy_insert AFTER INSERT ON people BEGIN INSERT INTO people_fts_legacy (rowid, name, person_id) VALUES (new.rowid, new.name, new.id); END",
		);
		db.run(
			"CREATE TRIGGER people_fts_legacy_delete AFTER DELETE ON people BEGIN DELETE FROM people_fts_legacy WHERE rowid = old.rowid; END",
		);
		db.run(
			"CREATE TRIGGER people_fts_legacy_update AFTER UPDATE OF name ON people BEGIN DELETE FROM people_fts_legacy WHERE rowid = old.rowid; INSERT INTO people_fts_legacy (rowid, name, person_id) VALUES (new.rowid, new.name, new.id); END",
		);

		const queries = parityQueries(people);
		expect(queries.length).toBeGreaterThanOrEqual(200);
		expectPeopleParity(db, queries);

		insertPerson(db, "person-added", "Parityadded Shuttleworth");
		insertPerson(db, "person-departed", "Paritydeparted Solus");
		db.run("UPDATE people SET name = name || ' Parityrenamed' WHERE id = 'person-0'");
		db.run("DELETE FROM people WHERE id = 'person-departed'");
		db.run("DELETE FROM people WHERE id = 'person-1'");

		expectPeopleParity(db, queries);
		expect(peopleFtsPage(db, "people_fts", "id", '"parityadded"*').rows.map((row) => row.id)).toEqual(["person-added"]);
		expect(peopleFtsPage(db, "people_fts", "id", '"parityrenamed"*').rows.map((row) => row.id)).toEqual(["person-0"]);
		expect(peopleFtsPage(db, "people_fts", "id", '"paritydeparted"*')).toEqual({ total: 0, rows: [] });
	});
});
