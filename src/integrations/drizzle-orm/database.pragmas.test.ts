import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { DatabaseFactory, queryCacheEntriesForMemoryKiB } from "./database.factory";

const root = mkdtempSync(join(tmpdir(), "reelvault-pragmas-"));
const created: DatabaseFactory[] = [];

/** A 819 MiB fixture keeps mmap sizing off the host's disk. */
const DATABASE_SIZE_BYTES = 819 * 1_024 * 1_024;

function createFactory(totalMemoryKiB: number): DatabaseFactory {
	const factory = new DatabaseFactory(join(root, `p-${totalMemoryKiB}.sqlite`), {
		totalMemoryKiB,
		databaseSizeBytes: DATABASE_SIZE_BYTES,
	});
	created.push(factory);

	return factory;
}

function pragmaValue(factory: DatabaseFactory, name: string): number {
	const row = factory.sqlite.query(`PRAGMA ${name}`).get() as Record<string, unknown> | null;
	const value = row ? Object.values(row)[0] : undefined;

	return typeof value === "number" ? value : Number(value);
}

afterAll(() => {
	for (const factory of created) factory.shutdown();

	removeTreeSync(root);
});

describe("database connection pragmas", () => {
	test("keeps temp B-trees on disk and the mmap at 64 MiB on a 1 GiB host", () => {
		const factory = createFactory(1_024 * 1_024); // 1 GiB
		expect(pragmaValue(factory, "temp_store")).toBe(1); // 1 = FILE
		expect(pragmaValue(factory, "threads")).toBe(2);
		expect(pragmaValue(factory, "mmap_size")).toBe(67_108_864);
	});

	test("uses four threads and maps the 819 MiB database with 10% headroom on a 32 GiB host", () => {
		const factory = createFactory(32 * 1_024 * 1_024); // 32 GiB
		expect(pragmaValue(factory, "temp_store")).toBe(2); // 2 = MEMORY
		expect(pragmaValue(factory, "threads")).toBe(4);
		expect(pragmaValue(factory, "mmap_size")).toBe(944_662_118);
	});

	test("sizes the compiled-statement cache from installed memory", () => {
		expect(queryCacheEntriesForMemoryKiB(1 * 1_024 * 1_024)).toBe(128);
		expect(queryCacheEntriesForMemoryKiB(4 * 1_024 * 1_024)).toBe(256);
		expect(queryCacheEntriesForMemoryKiB(8 * 1_024 * 1_024)).toBe(512);
		expect(queryCacheEntriesForMemoryKiB(64 * 1_024 * 1_024)).toBe(512);
		expect(queryCacheEntriesForMemoryKiB(undefined)).toBe(512);
	});

	test("refreshes planner statistics without leaving the analyze sample limit behind", async () => {
		const factory = createFactory(8 * 1_024 * 1_024); // 8 GiB
		factory.migrate();
		factory.sqlite.run("DELETE FROM sqlite_stat1");

		await factory.analyzeChunked();

		// Every partial index and populated shadow table gets a row; non-partial
		// indexes on the empty migrated tables are skipped by ANALYZE. The count is
		// the schema's partial-index set plus the populated FTS shadow tables.
		const stats = factory.sqlite.query("SELECT count(*) AS count FROM sqlite_stat1").get() as Record<string, unknown> | null;
		expect(stats?.count).toBe(22);
		expect(pragmaValue(factory, "analysis_limit")).toBe(0);
	});
});
