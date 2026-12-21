import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { DatabaseFactory } from "./database.factory";

function pragmaValue(factory: DatabaseFactory, name: string): number {
	const row = factory.sqlite.query(`PRAGMA ${name}`).get() as Record<string, unknown> | null;
	const value = row ? Object.values(row)[0] : undefined;

	return typeof value === "number" ? value : Number(value);
}

function statForIndex(factory: DatabaseFactory, table: string, index: string): string {
	const row = factory.sqlite.query("SELECT stat FROM sqlite_stat1 WHERE tbl = ? AND idx = ?").get(table, index) as Record<
		string,
		unknown
	> | null;

	return String(row?.stat);
}

test("first boot analyzes with a 1000-row sample and leaves the limit reset", () => {
	const root = mkdtempSync(join(tmpdir(), "rv-first-boot-analyze-"));
	const factory = new DatabaseFactory(join(root, "test.sqlite"));
	try {
		const sqlite = factory.sqlite;
		const originalRun = sqlite.run.bind(sqlite);
		const runs = stubMethod(sqlite, "run", (sql: string) => originalRun(sql));
		try {
			factory.migrate();
		} finally {
			runs.restore();
		}

		const sql = runs.calls.map(([statement]) => String(statement));
		expect(sql.filter((statement) => statement === "PRAGMA analysis_limit = 1000")).toEqual(["PRAGMA analysis_limit = 1000"]);
		expect(sql.filter((statement) => statement === "ANALYZE")).toEqual(["ANALYZE"]);
		expect(sql.filter((statement) => statement === "PRAGMA analysis_limit = 0")).toEqual(["PRAGMA analysis_limit = 0"]);
		expect(pragmaValue(factory, "analysis_limit")).toBe(0);
		// ANALYZE populated the planner rows for a partial index and an FTS
		// shadow table. A global row count is schema churn: every new index adds
		// one, so the two representative rows are pinned instead.
		expect(statForIndex(factory, "metadata_fts_config", "metadata_fts_config")).toBe("1 1");
		expect(statForIndex(factory, "worker_jobs", "worker_jobs_active_dedupe_unique")).toBe("0 0 0");
	} finally {
		factory.shutdown();
		removeTreeSync(root);
	}
});

test("analyzes media_files and metadata in full while other tables keep the 1000-row sample", async () => {
	const root = mkdtempSync(join(tmpdir(), "rv-chunked-analyze-"));
	const factory = new DatabaseFactory(join(root, "test.sqlite"));
	try {
		factory.migrate();
		const sqlite = factory.sqlite;
		const insertedAt = 1_700_000_000;
		sqlite.run("BEGIN");
		try {
			sqlite
				.query(
					"INSERT INTO libraries (id, name, type, created_at, updated_at) VALUES ('lib-a', 'A', 'movies', ?, ?), ('lib-b', 'B', 'movies', ?, ?)",
				)
				.run(insertedAt, insertedAt, insertedAt, insertedAt);
			sqlite
				.query(
					"INSERT INTO metadata (id, stable_key, title, type, release_date, created_at, updated_at) VALUES ('meta-1', 'meta-1', 'Title', 'movie', '2020-01-01', ?, ?)",
				)
				.run(insertedAt, insertedAt);
			sqlite
				.query("INSERT INTO movies (id, stable_key, metadata_id, created_at, updated_at) VALUES ('movie-1', 'movie-1', 'meta-1', ?, ?)")
				.run(insertedAt, insertedAt);
			const insertFile = sqlite.query(
				"INSERT INTO media_files (id, library_id, metadata_id, movie_id, file_path, file_name, file_size, is_default, created_at, updated_at) VALUES (?, ?, 'meta-1', 'movie-1', ?, ?, ?, 0, ?, ?)",
			);
			// 1,400 files in lib-a then 100 in lib-b (1,500 total): a 1,000-entry
			// sample of a library-leading index stops inside lib-a's entries.
			for (let i = 0; i < 1500; i++) {
				insertFile.run(`mf-${i}`, i < 1400 ? "lib-a" : "lib-b", `/media/${i}.mkv`, `${i}.mkv`, 1000 + i, insertedAt + i, insertedAt + i);
			}
			// 1,399 more movies then 100 tv_shows (1,500 titles with meta-1): the
			// type-leading index is ordered by type, so a 1,000-entry sample stops
			// inside the movies and understates the other type.
			const insertMetadata = sqlite.query(
				"INSERT INTO metadata (id, stable_key, title, type, release_date, created_at, updated_at) VALUES (?, ?, ?, ?, '2020-01-01', ?, ?)",
			);
			for (let i = 0; i < 1499; i++) {
				insertMetadata.run(`meta-x-${i}`, `sk-${i}`, `Title ${i}`, i < 1399 ? "movie" : "tv_show", insertedAt + i, insertedAt + i);
			}
			sqlite.run("COMMIT");
		} catch (error) {
			sqlite.run("ROLLBACK");
			throw error;
		}
		sqlite.run("DELETE FROM sqlite_stat1");

		const originalRun = sqlite.run.bind(sqlite);
		const runs = stubMethod(sqlite, "run", (sql: string) => originalRun(sql));
		try {
			await factory.analyzeChunked();
		} finally {
			runs.restore();
		}

		const sql = runs.calls.map(([statement]) => String(statement));
		const mediaFilesAt = sql.indexOf('ANALYZE "media_files"');
		expect(sql[mediaFilesAt - 1]).toBe("PRAGMA analysis_limit = 0");
		expect(sql[mediaFilesAt + 1]).toBe("PRAGMA analysis_limit = 0");
		const metadataAt = sql.indexOf('ANALYZE "metadata"');
		expect(sql[metadataAt - 1]).toBe("PRAGMA analysis_limit = 0");
		expect(sql[metadataAt + 1]).toBe("PRAGMA analysis_limit = 0");
		const librariesAt = sql.indexOf('ANALYZE "libraries"');
		expect(sql[librariesAt - 1]).toBe("PRAGMA analysis_limit = 1000");
		// 1,500 rows over 2 libraries: the full walk reports the true average.
		expect(statForIndex(factory, "media_files", "media_files_library_id_idx")).toBe("1500 750 1");
		expect(statForIndex(factory, "media_files", "media_files_library_size_idx")).toBe("1500 750 1");
		expect(statForIndex(factory, "media_files", "media_files_library_created_idx")).toBe("1500 750 1");
		// 1,500 titles over 2 types: the full walk reports the true per-type
		// average (the 1,000-row sample stops inside the movies and reads 550).
		expect(statForIndex(factory, "metadata", "metadata_type_original_title_idx")).toBe("1500 750 750");
		expect(pragmaValue(factory, "analysis_limit")).toBe(0);
	} finally {
		factory.shutdown();
		removeTreeSync(root);
	}
});

test("issues one ANALYZE per table on both connections, so both re-plan", async () => {
	const root = mkdtempSync(join(tmpdir(), "rv-chunked-analyze-both-"));
	const factory = new DatabaseFactory(join(root, "test.sqlite"));
	try {
		factory.migrate();
		let txClient: Database | undefined;
		await factory.transaction((tx) => {
			txClient = tx.$client;

			return Promise.resolve();
		});
		const tableCountRow = factory.sqlite
			.query("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
			.get() as Record<string, unknown> | null;
		const tableCount = Number(tableCountRow?.count);

		// Issuance per connection is the invariant: both connections share the
		// statistics tables, so only the statements each connection runs show
		// that the transaction connection re-plans too.
		const originalRun = Database.prototype.run;
		let mainAnalyzes = 0;
		let txAnalyzes = 0;
		let mainMediaFilesAnalyzes = 0;
		let txMediaFilesAnalyzes = 0;
		const runSpy = spyOn(Database.prototype, "run").mockImplementation(function (
			this: Database,
			...args: Parameters<typeof originalRun>
		): ReturnType<typeof originalRun> {
			const statement = String(args[0]);
			if (statement.startsWith("ANALYZE ")) {
				if (this === factory.sqlite) {
					mainAnalyzes++;
					if (statement === 'ANALYZE "media_files"') mainMediaFilesAnalyzes++;
				} else if (this === txClient) {
					txAnalyzes++;
					if (statement === 'ANALYZE "media_files"') txMediaFilesAnalyzes++;
				}
			}

			return originalRun.apply(this, args);
		});
		try {
			await factory.analyzeChunked();
		} finally {
			runSpy.mockRestore();
		}

		expect(mainAnalyzes).toBe(tableCount);
		expect(txAnalyzes).toBe(tableCount);
		expect(mainMediaFilesAnalyzes).toBe(1);
		expect(txMediaFilesAnalyzes).toBe(1);
	} finally {
		factory.shutdown();
		removeTreeSync(root);
	}
});
