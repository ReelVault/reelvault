import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { SqliteOfflineCatalogRebuildService } from "./offline-catalog-rebuild.service";
import type { CanonicalSidecarDocument } from "./sidecar.types";

interface SqlCounts {
	begins: number;
	commits: number;
	rollbacks: number;
	episodeExistenceSelects: number;
}

/** Counts the transaction and episode-existence statements the rebuild issues. */
function trackSql(): { counts: SqlCounts; restore: () => void } {
	const originalRun = Database.prototype.run;
	const originalQuery = Database.prototype.query;
	const counts: SqlCounts = { begins: 0, commits: 0, rollbacks: 0, episodeExistenceSelects: 0 };
	const runSpy = spyOn(Database.prototype, "run").mockImplementation(function (
		this: Database,
		...args: Parameters<typeof originalRun>
	): ReturnType<typeof originalRun> {
		const sql = args[0];
		if (sql === "BEGIN") counts.begins++;
		if (sql === "COMMIT") counts.commits++;
		if (sql === "ROLLBACK") counts.rollbacks++;
		return originalRun.apply(this, args);
	});
	const querySpy = spyOn(Database.prototype, "query").mockImplementation(function (
		this: Database,
		sql: string,
	): ReturnType<typeof originalQuery> {
		if (sql.startsWith("SELECT id FROM episodes WHERE season_id")) counts.episodeExistenceSelects++;
		return originalQuery.call(this, sql);
	} as typeof originalQuery);

	return {
		counts,
		restore: () => {
			runSpy.mockRestore();
			querySpy.mockRestore();
		},
	};
}

test("offline rebuild writes a catalog database from the sidecars and media files on disk", async () => {
	const directory = await mkdtemp(join(tmpdir(), "reelvault-rebuild-"));
	const movieDirectory = join(directory, "Movie");
	const outputDatabasePath = join(directory, "catalog.sqlite");
	await mkdir(movieDirectory);
	await Promise.all([
		writeFile(join(movieDirectory, "movie.nfo"), "<movie><title>Offline Movie</title><tmdbid>1</tmdbid></movie>"),
		writeFile(join(movieDirectory, "Movie.mkv"), "video"),
	]);
	try {
		const report = await new SqliteOfflineCatalogRebuildService().rebuild({
			libraries: [{ id: crypto.randomUUID(), type: "movies", paths: [directory] }],
			outputDatabasePath,
		});
		expect(report).toMatchObject({ importedMovies: 1, importedMediaFiles: 1, skipped: [] });

		const catalog = new Database(outputDatabasePath, { readonly: true });
		try {
			expect(catalog.query("SELECT title FROM metadata").all()).toEqual([{ title: "Offline Movie" }]);
			expect(catalog.query("SELECT file_name FROM media_files").all()).toEqual([{ file_name: "Movie.mkv" }]);
		} finally {
			catalog.close();
		}
	} finally {
		await removeTree(directory);
	}
});

test("skips an oversized ReelVault NFO and imports the valid title beside it", async () => {
	const directory = await mkdtemp(join(tmpdir(), "reelvault-rebuild-oversized-"));
	const oversizedDirectory = join(directory, "Oversized");
	const validDirectory = join(directory, "Valid");
	const outputDatabasePath = join(directory, "catalog.sqlite");
	const oversizedDocument = `<reelvault>${"x".repeat(2 * 1024 * 1024)}</reelvault>`;
	await Promise.all([mkdir(oversizedDirectory), mkdir(validDirectory)]);
	await Promise.all([
		writeFile(join(oversizedDirectory, "movie.reelvault.nfo"), oversizedDocument),
		writeFile(join(oversizedDirectory, "Oversized.mkv"), "video"),
		writeFile(join(validDirectory, "movie.nfo"), "<movie><title>Valid Movie</title></movie>"),
		writeFile(join(validDirectory, "Valid.mkv"), "video"),
	]);
	try {
		const report = await new SqliteOfflineCatalogRebuildService().rebuild({
			libraries: [{ id: crypto.randomUUID(), type: "movies", paths: [directory] }],
			outputDatabasePath,
		});

		expect(report).toEqual({
			importedMovies: 1,
			importedMediaFiles: 1,
			skipped: [{ path: join(oversizedDirectory, "movie.reelvault.nfo"), reason: "unsupported or invalid movie sidecar" }],
		});

		const catalog = new Database(outputDatabasePath, { readonly: true });
		try {
			expect(catalog.query("SELECT title FROM metadata").all()).toEqual([{ title: "Valid Movie" }]);
			expect(catalog.query("SELECT file_name FROM media_files").all()).toEqual([{ file_name: "Valid.mkv" }]);
		} finally {
			catalog.close();
		}
	} finally {
		await removeTree(directory);
	}
}, 30_000); // writes 2 MiB and migrates a catalog: slow only while the full suite loads the disk

test("imports 1,000 episodes in one transaction with no episode-existence selects", async () => {
	const directory = await mkdtemp(join(tmpdir(), "reelvault-rebuild-large-"));
	const showDirectory = join(directory, "Show");
	const outputDatabasePath = join(directory, "catalog.sqlite");
	await mkdir(showDirectory);
	await writeFile(join(showDirectory, "tvshow.nfo"), "<tvshow><title>Measure Show</title></tvshow>");
	const episodeWrites: Array<Promise<void>> = [];
	for (let episode = 1; episode <= 1_000; episode++) {
		episodeWrites.push(writeFile(join(showDirectory, `S01E${String(episode).padStart(2, "0")}.mkv`), "video"));
	}
	await Promise.all(episodeWrites);

	const sql = trackSql();
	try {
		const report = await new SqliteOfflineCatalogRebuildService().rebuild({
			libraries: [{ id: crypto.randomUUID(), type: "tv_shows", paths: [directory] }],
			outputDatabasePath,
		});
		sql.restore();

		expect(report).toMatchObject({ importedMovies: 1, importedMediaFiles: 1_000, skipped: [] });
		expect(sql.counts).toEqual({ begins: 1, commits: 1, rollbacks: 0, episodeExistenceSelects: 0 });

		const catalog = new Database(outputDatabasePath, { readonly: true });
		try {
			expect(
				catalog
					.query(
						"SELECT (SELECT COUNT(*) FROM libraries) AS libraries, (SELECT COUNT(*) FROM library_paths) AS library_paths, " +
							"(SELECT COUNT(*) FROM metadata) AS metadata, (SELECT COUNT(*) FROM seasons) AS seasons, " +
							"(SELECT COUNT(*) FROM episodes) AS episodes, (SELECT COUNT(*) FROM media_files) AS media_files",
					)
					.get(),
			).toEqual({ libraries: 1, library_paths: 1, metadata: 1, seasons: 1, episodes: 1_000, media_files: 1_000 });
			expect(catalog.query("SELECT episode_number FROM episodes WHERE episode_number IN (1, 1000) ORDER BY episode_number").all()).toEqual([
				{ episode_number: 1 },
				{ episode_number: 1_000 },
			]);
			expect(catalog.query("PRAGMA foreign_key_check").all()).toEqual([]);
		} finally {
			catalog.close();
		}
	} finally {
		sql.restore();
		await removeTree(directory);
	}
	// 1,000 file writes and a catalog rebuild: I/O bound on a shared runner, not a speed assertion.
}, 30_000);

test("rolls back and leaves the target catalog unchanged when a sidecar read fails mid import", async () => {
	const directory = await mkdtemp(join(tmpdir(), "reelvault-rebuild-failure-"));
	const outputDatabasePath = join(directory, "catalog.sqlite");
	const originalBytes = Buffer.from("unchanged catalog");
	let reads = 0;
	const failure = new Error("sidecar reader failed mid import");
	const document: CanonicalSidecarDocument = { mediaKind: "movie", identifiers: {}, artwork: {}, title: "Offline Movie" };
	const service = new SqliteOfflineCatalogRebuildService(() => {
		reads++;
		if (reads > 1) throw failure;

		return Promise.resolve(document);
	});
	await Promise.all([mkdir(join(directory, "MovieA")), mkdir(join(directory, "MovieB")), writeFile(outputDatabasePath, originalBytes)]);
	await Promise.all([
		writeFile(join(directory, "MovieA", "movie.nfo"), "<movie />"),
		writeFile(join(directory, "MovieA", "MovieA.mkv"), "video"),
		writeFile(join(directory, "MovieB", "movie.nfo"), "<movie />"),
		writeFile(join(directory, "MovieB", "MovieB.mkv"), "video"),
	]);

	const sql = trackSql();
	try {
		await expect(
			service.rebuild({
				libraries: [{ id: crypto.randomUUID(), type: "movies", paths: [directory] }],
				outputDatabasePath,
			}),
		).rejects.toBe(failure);
		sql.restore();

		expect(sql.counts.rollbacks).toBe(1);
		expect(await readFile(outputDatabasePath)).toEqual(originalBytes);
		expect((await readdir(directory)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
	} finally {
		sql.restore();
		await removeTree(directory);
	}
});
