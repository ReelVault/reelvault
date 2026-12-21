import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DomainError } from "@/utils/errors/domain.errors";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { MIGRATIONS_DIR } from "./constants/migrations.constants";
import { DatabaseFactory, MIGRATIONS_TABLE_NAME } from "./database.factory";

const FUTURE_TAG = "20991231235999_future_release";
const root = mkdtempSync(join(tmpdir(), "reelvault-migration-safety-"));
const created: DatabaseFactory[] = [];

function createFactory(name: string): DatabaseFactory {
	const factory = new DatabaseFactory(join(root, `${name}.sqlite`));
	created.push(factory);

	return factory;
}

function knownTags(): string[] {
	return readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.toSorted();
}

afterAll(() => {
	for (const factory of created) factory.shutdown();
	removeTreeSync(root);
});

describe("migration schema compatibility", () => {
	test("refuses to migrate a database with an unknown applied migration tag", () => {
		const factory = createFactory("future-schema");
		factory.sqlite.run(
			`CREATE TABLE ${MIGRATIONS_TABLE_NAME} (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric, name text, applied_at TEXT)`,
		);
		factory.sqlite.run(`INSERT INTO ${MIGRATIONS_TABLE_NAME} (hash, created_at, name) VALUES (?, ?, ?)`, [
			"synthetic-future-hash",
			4102444800000,
			FUTURE_TAG,
		]);

		let caught: unknown;
		try {
			factory.migrate();
		} catch (error) {
			caught = error;
		}

		expect(caught).toMatchObject({
			category: "internal",
			code: "database.schema_newer",
			params: { unknownTags: FUTURE_TAG, unknownTagCount: 1 },
		});
		expect((caught as DomainError).details).toEqual({ unknownTags: [FUTURE_TAG] });
		expect(factory.sqlite.query(`SELECT name FROM ${MIGRATIONS_TABLE_NAME}`).get()).toEqual({ name: FUTURE_TAG });
	});

	test("migrates a database whose applied tags are all known", () => {
		const factory = createFactory("current-schema");

		const { applied } = factory.migrate();

		expect(applied).toBe(knownTags().length);
		expect(factory.getAppliedMigrationTags()).toEqual(knownTags());
	});

	test("re-running migrations leaves the playback events table in place without applying anything twice", () => {
		const factory = createFactory("repeated-schema");

		const first = factory.migrate();
		const second = factory.migrate();

		expect(second.applied).toBe(first.applied);
		expect(factory.getAppliedMigrationTags()).toEqual(knownTags());
		expect(factory.sqlite.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'playback_events'").get()).toEqual({
			name: "playback_events",
		});
	});

	test("re-running migrations keeps the audio-description and subtitle flag columns", () => {
		const factory = createFactory("stream-flags-schema");
		const first = factory.migrate();
		const columns = (table: string) =>
			factory.sqlite.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string; dflt_value: string | null }>;

		const audioColumns = columns("media_file_audio_streams");
		const subtitleColumns = columns("subtitles");
		expect(audioColumns.find((column) => column.name === "is_visual_impaired")?.dflt_value).toBe("false");
		expect(subtitleColumns.find((column) => column.name === "machine_translated")?.dflt_value).toBe("false");
		expect(subtitleColumns.find((column) => column.name === "foreign_parts_only")?.dflt_value).toBe("false");
		expect(subtitleColumns.find((column) => column.name === "fps")?.dflt_value).toBe(null);

		const second = factory.migrate();

		expect(second.applied).toBe(first.applied);
		expect(columns("media_file_audio_streams")).toEqual(audioColumns);
		expect(columns("subtitles")).toEqual(subtitleColumns);
	});

	test("the media chapters table keeps its columns and indexes across repeated migrations", () => {
		const factory = createFactory("chapters-schema");
		const first = factory.migrate();

		const columns = factory.sqlite.query("PRAGMA table_info(media_chapters)").all() as Array<{ name: string }>;
		const indexes = factory.sqlite
			.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'media_chapters' ORDER BY name")
			.all() as Array<{ name: string }>;

		expect(columns.map((column) => column.name)).toEqual([
			"id",
			"media_file_id",
			"title",
			"start_seconds",
			"end_seconds",
			"chapter_index",
			"created_at",
			"updated_at",
		]);
		expect(indexes.map((index) => index.name)).toEqual([
			"media_chapters_media_file_index_idx",
			"media_chapters_media_file_start_idx",
			"sqlite_autoindex_media_chapters_1",
		]);

		const second = factory.migrate();

		expect(second.applied).toBe(first.applied);
		expect(
			factory.sqlite
				.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'media_chapters' ORDER BY name")
				.all() as Array<{ name: string }>,
		).toEqual(indexes);
	});
});

describe("person provider columns", () => {
	test("a fresh migrate carries the provider columns on people and has no person_providers table", () => {
		const factory = createFactory("person-provider-columns-schema");
		factory.migrate();

		const columns = factory.sqlite.query("PRAGMA table_info(people)").all() as Array<{ name: string }>;
		expect(columns.map((column) => column.name)).toContain("provider_name");
		expect(columns.map((column) => column.name)).toContain("provider_external_id");
		expect(factory.sqlite.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'person_providers'").get()).toBeNull();
	});
});
