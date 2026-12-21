import { Database } from "bun:sqlite";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { SqliteConnection } from "./database-connection.connection";
import { DatabaseFactory, pageCacheKiBForMemoryKiB } from "./database.factory";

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

function pragmaValueOn(connection: Database, name: string): number {
	const row = connection.query(`PRAGMA ${name}`).get() as Record<string, unknown> | null;
	const value = row ? Object.values(row)[0] : undefined;

	return typeof value === "number" ? value : Number(value);
}

function pragmaValue(factory: DatabaseFactory, name: string): number {
	return pragmaValueOn(factory.sqlite, name);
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
		expect(pragmaValue(factory, "cache_size")).toBe(-16_384); // 16 MiB page-cache floor, in KiB
	});

	test("caps helper threads at two per connection and maps the 819 MiB database with 10% headroom on a 32 GiB host", async () => {
		const factory = createFactory(32 * 1_024 * 1_024); // 32 GiB
		expect(pragmaValue(factory, "temp_store")).toBe(2); // 2 = MEMORY
		// Measured flat from 0 to 4 on the real catalog (census, boot ANALYZE,
		// CREATE INDEX); two per connection keeps the pair under Bun's
		// MAX_WORKER_THREADS=8 build cap instead of saturating it.
		expect(pragmaValue(factory, "threads")).toBe(2);
		expect(pragmaValue(factory, "mmap_size")).toBe(944_662_118);

		let txThreads: number | undefined;
		await factory.transaction((tx) => {
			txThreads = pragmaValueOn(tx.$client, "threads");

			return Promise.resolve();
		});
		expect(txThreads).toBe(2);
	});

	test("holds the compiled-statement cache at the 512-entry floor on a low-RAM host and at 512 on a large host", () => {
		// The cache size is Bun's process-wide `MAX_QUERY_CACHE_SIZE` static, set
		// once at module load and consulted by every connection — it is not a
		// per-connection pragma and no longer scales with RAM (RSS measured flat
		// across caps 20/128/512/4096), so both simulated hosts pin the same 512.
		createFactory(512 * 1_024); // 512 MiB
		expect(Database.MAX_QUERY_CACHE_SIZE).toBe(512);
		createFactory(64 * 1_024 * 1_024); // 64 GiB
		expect(Database.MAX_QUERY_CACHE_SIZE).toBe(512);
	});

	test("sizes the page cache from installed memory with the minimum for unknown RAM", () => {
		expect(pageCacheKiBForMemoryKiB(1 * 1_024 * 1_024)).toBe(16_384);
		expect(pageCacheKiBForMemoryKiB(8 * 1_024 * 1_024)).toBe(104_857);
		expect(pageCacheKiBForMemoryKiB(32 * 1_024 * 1_024)).toBe(131_072);
		expect(pageCacheKiBForMemoryKiB(undefined)).toBe(16_384);
	});

	test("creates the database, WAL and SHM readable only by the owner", () => {
		const factory = createFactory(6 * 1_024 * 1_024);
		// The WAL/SHM appear with the first write; SQLite gives them the database's mode.
		factory.sqlite.run("CREATE TABLE mode_probe (id INTEGER)");

		for (const suffix of ["", "-wal", "-shm"]) {
			expect(statSync(`${factory.sqlite.filename}${suffix}`).mode & 0o777).toBe(0o600);
		}
	});

	test("refuses a database path that is a symbolic link", () => {
		const target = join(root, "symlink-target.sqlite");
		const link = join(root, "symlink-db.sqlite");
		writeFileSync(target, "", { mode: 0o600 });
		symlinkSync(target, link);

		expect(() => new SqliteConnection(link)).toThrow(
			expect.objectContaining({ category: "validation", code: "validation.invalid_request" }),
		);
	});

	test("sets an owner-only umask before opening a production database", () => {
		const path = join(root, "umask-probe.sqlite");
		const result = Bun.spawnSync(
			[
				process.execPath,
				"--no-env-file",
				"-e",
				`import { SqliteConnection } from "./src/integrations/drizzle-orm/database-connection.connection.ts";
import { statSync } from "node:fs";
const path = process.argv[1];
new SqliteConnection(path).closeAll();
console.log((process.umask() & 0o777).toString(8), (statSync(path).mode & 0o777).toString(8));`,
				path,
			],
			{ env: { ...Bun.env, NODE_ENV: "production", REELVAULT_TEST_MODE: "false" }, stdout: "pipe", stderr: "pipe" },
		);
		expect(result.exitCode).toBe(0);
		expect(result.stdout.toString().trim()).toBe("77 600");
	});

	test("refreshes planner statistics without leaving the analyze sample limit behind", async () => {
		const factory = createFactory(8 * 1_024 * 1_024); // 8 GiB
		factory.migrate();
		factory.sqlite.run("DELETE FROM sqlite_stat1");

		await factory.analyzeChunked();

		// Every partial index and populated shadow table gets a row; non-partial
		// indexes on the empty migrated tables are skipped by ANALYZE. One row of
		// each kind is pinned: a global count is schema churn, not behavior.
		const stats = factory.sqlite
			.query(
				`SELECT tbl, idx, stat FROM sqlite_stat1
				WHERE (tbl = 'metadata_fts_config' AND idx = 'metadata_fts_config')
					OR (tbl = 'worker_jobs' AND idx = 'worker_jobs_active_dedupe_unique')
				ORDER BY tbl, idx`,
			)
			.all();
		expect(stats).toEqual([
			{ tbl: "metadata_fts_config", idx: "metadata_fts_config", stat: "1 1" },
			{ tbl: "worker_jobs", idx: "worker_jobs_active_dedupe_unique", stat: "0 0 0" },
		]);
		expect(pragmaValue(factory, "analysis_limit")).toBe(0);
	});
});

describe("database mmap refresh via optimize", () => {
	test("maps the grown file on both connections when optimize runs after a scan-sized insert", async () => {
		// No databaseSizeBytes override: sizing follows the real file. A fresh
		// database starts at the 64 MiB floor; one 80 MiB zeroblob row grows it
		// to 20,502 pages of 4,096 bytes, so the refreshed window is
		// floor(20,502 × 4,096 × 1.1) = 92,373,811 on a 32 GiB host.
		const factory = new DatabaseFactory(join(root, "grown.sqlite"), { totalMemoryKiB: 32 * 1_024 * 1_024 });
		created.push(factory);
		expect(pragmaValue(factory, "mmap_size")).toBe(67_108_864);

		let txMmapBefore: number | undefined;
		await factory.transaction((tx) => {
			txMmapBefore = pragmaValueOn(tx.$client, "mmap_size");

			return Promise.resolve();
		});
		expect(txMmapBefore).toBe(67_108_864);

		factory.sqlite.run("CREATE TABLE mmap_growth_probe (payload BLOB)");
		factory.sqlite.run("INSERT INTO mmap_growth_probe VALUES (zeroblob(83886080))");
		expect(pragmaValue(factory, "page_count")).toBe(20_502);
		// Growth alone does not resize the window; optimize() is the refresher.
		expect(pragmaValue(factory, "mmap_size")).toBe(67_108_864);

		factory.optimize();
		expect(pragmaValue(factory, "mmap_size")).toBe(92_373_811);

		let txMmapAfter: number | undefined;
		await factory.transaction((tx) => {
			txMmapAfter = pragmaValueOn(tx.$client, "mmap_size");

			return Promise.resolve();
		});
		expect(txMmapAfter).toBe(92_373_811);

		// Checkpointing the WAL and repeating optimize keep the same window.
		factory.sqlite.run("PRAGMA wal_checkpoint(TRUNCATE)");
		factory.optimize();
		expect(pragmaValue(factory, "mmap_size")).toBe(92_373_811);
	});

	test("keeps the 64 MiB mmap floor after optimize on a small database", () => {
		const factory = new DatabaseFactory(join(root, "small.sqlite"), { totalMemoryKiB: 32 * 1_024 * 1_024 });
		created.push(factory);

		factory.optimize();

		expect(pragmaValue(factory, "mmap_size")).toBe(67_108_864);
	});

	test("shrinks the page cache on both connections when optimize runs and keeps the scanned rows readable", async () => {
		const factory = new DatabaseFactory(join(root, "shrink.sqlite"), { totalMemoryKiB: 1 * 1024 * 1024 });
		created.push(factory);
		factory.sqlite.run("CREATE TABLE shrink_probe (id INTEGER PRIMARY KEY, payload TEXT)");
		factory.sqlite.run("INSERT INTO shrink_probe VALUES (1, 'alpha'), (2, 'beta')");

		let txClient: Database | undefined;
		await factory.transaction((tx) => {
			txClient = tx.$client;

			return Promise.resolve();
		});

		// The shrink issuance is the invariant: the RSS it releases depends on
		// the host allocator, so the statements per connection are pinned here
		// and the rows it must not disturb are asserted as the outcome.
		const originalRun = Database.prototype.run;
		let mainShrinks = 0;
		let txShrinks = 0;
		const runSpy = spyOn(Database.prototype, "run").mockImplementation(function (
			this: Database,
			...args: Parameters<typeof originalRun>
		): ReturnType<typeof originalRun> {
			if (args[0] === "PRAGMA shrink_memory") {
				if (this === factory.sqlite) mainShrinks++;
				if (this === txClient) txShrinks++;
			}

			return originalRun.apply(this, args);
		});
		try {
			factory.optimize();
		} finally {
			runSpy.mockRestore();
		}

		expect(mainShrinks).toBe(1);
		expect(txShrinks).toBe(1);
		expect(factory.sqlite.query("SELECT id, payload FROM shrink_probe ORDER BY id").all()).toEqual([
			{ id: 1, payload: "alpha" },
			{ id: 2, payload: "beta" },
		]);
	});

	test("keeps the 64 MiB mmap floor after optimize on a low-memory host", () => {
		const factory = createFactory(1_024 * 1_024); // 1 GiB, 819 MiB database override

		factory.optimize();

		expect(pragmaValue(factory, "mmap_size")).toBe(67_108_864);
	});
});

describe("database health probe", () => {
	test("the probe connection is query-only and waits at most its short lock budget", () => {
		const factory = createFactory(1_024 * 1_024);
		const probe = factory.getProbeClient();

		// A probe sharing the main connection would inherit its 5 s wait; the
		// short budget is the fix, so it is the invariant this pins.
		expect(pragmaValueOn(probe, "busy_timeout")).toBe(250);
		expect(pragmaValueOn(probe, "query_only")).toBe(1);
		expect(pragmaValue(factory, "busy_timeout")).toBe(5000);
		expect(probe).not.toBe(factory.sqlite);
	});

	test("the probe reads the database file and cannot write it", () => {
		const factory = createFactory(1_024 * 1_024);

		expect(factory.ping()).toBe("ok");
		expect(() => factory.getProbeClient().run("CREATE TABLE probe_write (id INTEGER)")).toThrow(
			expect.objectContaining({ code: "SQLITE_READONLY" }),
		);
	});

	test("the probe answers while a write transaction holds the write lock", async () => {
		const factory = createFactory(1_024 * 1_024);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let markEntered!: () => void;
		const entered = new Promise<void>((resolve) => {
			markEntered = resolve;
		});
		const holder = factory.transaction(
			async () => {
				markEntered();
				await gate;
			},
			{ immediate: true },
		);
		await entered;

		try {
			// WAL lets the probe read while the writer is open; it must not queue
			// on the in-process write lock.
			expect(factory.ping()).toBe("ok");
		} finally {
			release();
			await holder;
		}
	});

	test("shutdown closes the probe connection", () => {
		const factory = createFactory(1_024 * 1_024);
		const probe = factory.getProbeClient();

		factory.shutdown();

		expect(() => probe.query("SELECT 1 FROM sqlite_schema LIMIT 1").get()).toThrow("Cannot use a closed database");
	});
});

describe("database shutdown", () => {
	// bun:sqlite tolerates a repeated close(), so "closes nothing again" is the invariant
	// that distinguishes an idempotent shutdown from a merely unthrowing one.
	test("a second shutdown closes nothing again", () => {
		const factory = createFactory(1_024 * 1_024);
		const closeSpy = spyOn(factory.sqlite, "close");

		expect(factory.shutdown()).toBeUndefined();
		expect(factory.shutdown()).toBeUndefined();

		expect(closeSpy).toHaveBeenCalledTimes(1);
		closeSpy.mockRestore();
	});

	// A failed first close must neither skip the transaction connection nor
	// consume the one shutdown: the retry closes both, and only then is a
	// later shutdown a no-op. The close calls themselves are the invariant.
	test("a failed first close still closes the transaction connection and allows a retry", async () => {
		const factory = createFactory(1_024 * 1_024);
		let txClient: Database | undefined;
		await factory.transaction((tx) => {
			txClient = tx.$client;

			return Promise.resolve();
		});
		if (!txClient) throw new Error("Expected a transaction connection");
		const failure = new Error("main connection close failed");
		const mainClose = spyOn(factory.sqlite, "close").mockImplementationOnce(() => {
			throw failure;
		});
		const txClose = spyOn(txClient, "close");

		let caught: unknown;
		try {
			factory.shutdown();
		} catch (error) {
			caught = error;
		}
		const firstMainCloses = mainClose.mock.calls.length;
		const firstTxCloses = txClose.mock.calls.length;
		const retryResult = factory.shutdown();
		const totalMainCloses = mainClose.mock.calls.length;
		const totalTxCloses = txClose.mock.calls.length;
		const thirdResult = factory.shutdown();
		mainClose.mockRestore();
		txClose.mockRestore();

		expect(caught).toBe(failure);
		expect(firstMainCloses).toBe(1);
		expect(firstTxCloses).toBe(1);
		expect(retryResult).toBeUndefined();
		expect(totalMainCloses).toBe(2);
		expect(totalTxCloses).toBe(2);
		expect(thirdResult).toBeUndefined();
	});
});
