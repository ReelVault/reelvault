// blocks: ok-file — lists the migrations folder once at start-up
import { Database } from "bun:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { sleep } from "bun";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate as runMigrations } from "drizzle-orm/bun-sqlite/migrator";
import { env } from "@/config/env.config";
import { withTimeout } from "@/utils/async/promise.utils";
import { GIB, KIB, MIB } from "@/utils/bytes/bytes.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { restrictToOwnerSync } from "@/utils/filesystem/file.utils";
import { clamp } from "@/utils/math/math.utils";
import { getTotalMemoryKiB } from "@/utils/memory/mem.utils";
import { isRecord } from "@/utils/types/type.utils";
import { MIGRATIONS_DIR } from "./constants/migrations.constants";
import type { DatabaseTransaction, DatabaseTransactionOptions, DatabaseType } from "./database.types";
import { FTS_OPTIMIZE_INDEXES, needsFtsOptimize } from "./fts-optimize.utils";
import { ensureFtsObjects } from "./query/fts.initializer";
import { createQueuedWriteClient, createWriteLock, wrapClientByScope } from "./query/write-queue.utils";
import { DatabaseQueryLogger, instrumentSqliteClient } from "./query-logger.logger";
import { relations } from "./relations.schema";

export interface DatabaseFactoryOptions {
	/**
	 * Counts executed statements so benchmarks/tests can assert query counts.
	 * Off by default; dev mode and `APP_SLOW_QUERY_LOG=true` keep the previous
	 * diagnostic behavior. Never enabled on the production path.
	 */
	queryStats?: boolean | undefined;
	/** Test seam: override detected total RAM (KiB) for pragma sizing. */
	totalMemoryKiB?: number | undefined;
	/** Test seam: override the measured database size (bytes) for mmap sizing. */
	databaseSizeBytes?: number | undefined;
}

/**
 * Below this much installed RAM, temp B-trees spill to disk and `mmap_size` is
 * capped. A fixed `temp_store = MEMORY` measured +61 MB RSS for a 2M-row
 * GROUP BY (vs +3 MB with FILE) — an OOM risk on a 1-2 GB NAS/Raspberry Pi.
 */
const LOW_MEMORY_KIB = 2 * MIB;

/**
 * SQLite helper threads (`PRAGMA threads`, per connection) only accelerate
 * the sorter paths — large sorts, GROUP BY sorts and CREATE INDEX — and
 * Bun's SQLite is built with `MAX_WORKER_THREADS=8`, so two connections at
 * 4 already saturate that cap. Measured on the real catalog (489k crew
 * rows), census, boot ANALYZE and CREATE INDEX were flat from 0 to 4
 * threads, with 2 never slower than 4, so both connections cap at 2.
 */
const WORKER_THREADS = 2;

/** A 64 MiB mmap floor, a 2 GiB ceiling, and 10% headroom over the database file. */
const MIN_MMAP_BYTES = 64 * MIB;
const MAX_MMAP_BYTES = 2 * GIB;
const MMAP_DB_SIZE_FACTOR = 1.1;

/**
 * SQLite samples an index instead of walking every row when `ANALYZE` runs with
 * a limit set. A full analyze holds the event loop for seconds on a large
 * catalog; 1,000 rows per index keeps the statistics representative while
 * bounding the synchronous statement. Reset to 0 afterwards so an explicit
 * full analyze elsewhere is unaffected.
 */
const ANALYZE_SAMPLE_ROWS = 1_000;

/**
 * The one table `analyzeChunked` analyzes in full (no sample limit). The
 * library-leading media_files indexes are sorted by library_id, so the
 * 1,000-entry sample sits inside the first library and extrapolates badly:
 * on the real catalog (19,052 files in 4 libraries) sqlite_stat1 read 1,001
 * rows per library against the true 4,763 average, understating library
 * selectivity ~4.7x when the planner weighs the library indexes against the
 * created_at ones. Measured on that catalog: the full walk is ~17 ms vs
 * ~5 ms sampled, yields on both sides via `analyzeChunked`, and every
 * library-page plan is unchanged.
 */
const FULL_ANALYZE_TABLE = "media_files";

/** Hard deadline for the out-of-process SQLite consistency check. */
const DATABASE_CHECK_TIMEOUT_MS = 60_000;
/** `VACUUM INTO` rewrites the whole database; give a large library a generous but finite window. */
const DATABASE_BACKUP_TIMEOUT_MS = 10 * 60_000;

/** The journal table Drizzle creates to record applied migrations. */
export const MIGRATIONS_TABLE_NAME = "__drizzle_migrations";

/** FTS5's special `optimize` insert cannot be expressed through Drizzle; the names come from the fixed index list. */
const FTS_OPTIMIZE_STATEMENTS: readonly string[] = FTS_OPTIMIZE_INDEXES.map((name) => `INSERT INTO ${name}(${name}) VALUES('optimize')`);

/** SQLite identifiers are double-quoted; an embedded quote is doubled. */
function quoteIdentifier(identifier: string): string {
	return `"${identifier.replaceAll('"', '""')}"`;
}

/**
 * Bun caches compiled statements per SQL text (an LRU, default 20 entries).
 * The query layer builds SQL text dynamically — filter combinations, sorts
 * and projections — so the hot working set of distinct texts runs well past
 * 20, and every execution of an evicted text re-compiles its SQL (measured
 * +2.4 us for a point query to +9.5 us for a join per statement). The
 * `database` bench ("compiled-statement working set") measures the
 * difference.
 *
 * `MAX_QUERY_CACHE_SIZE` is a process-wide Bun static consulted by every
 * connection (both factory connections share it), not a per-connection
 * pragma, so it is set once here at load. The size is a flat 512 entries on
 * every host: RSS was measured flat across caps 20/128/512/4096 after 3,000
 * distinct texts (44.6-45.4 MiB), so the previous RAM scaling — 128 entries
 * on a 1 GiB host, unknown RAM at the same floor — saved no measurable
 * memory and only paid the re-compile cost on small hosts.
 */
const QUERY_CACHE_ENTRIES = 512;

/** SQLite page cache per connection: 1.25% of RAM, clamped to 16-128 MiB. Unknown RAM takes the 16 MiB minimum. */
export function pageCacheKiBForMemoryKiB(totalKiB: number | undefined): number {
	if (!totalKiB) return 16 * KIB;

	return clamp(Math.floor(totalKiB * 0.0125), 16 * KIB, 128 * KIB);
}

Database.MAX_QUERY_CACHE_SIZE = QUERY_CACHE_ENTRIES;

/**
 * One top-level transaction or queued write. Closed when it ends, so a
 * continuation that outlives it stops using that transaction's connection and
 * lock.
 */
interface WriteScope {
	open: boolean;
}

interface TransactionContext {
	depth: number;
	scope: WriteScope;
}

export class DatabaseFactory {
	public readonly sqlite: Database;
	public readonly db: DatabaseType;
	/**
	 * Dedicated connection for top-level transactions. SQLite allows a single
	 * writer: keeping transactions on their own connection prevents plain
	 * statements from unrelated tasks from interleaving into an open transaction
	 * (previously their writes were silently rolled back with it). WAL lets the
	 * main connection keep reading while a transaction holds the write lock.
	 */
	private readonly path: string;
	private readonly queryLogger: DatabaseQueryLogger;
	private readonly memoryOverrideKiB: number | undefined;
	private readonly databaseSizeOverrideBytes: number | undefined;
	private txSqlite: Database | null = null;
	/** Set only once both connections have closed, so a failed `shutdown()` can be retried and a successful one is a no-op afterwards. */
	private closed = false;
	private txDb: DatabaseType | null = null;
	private readonly als = new AsyncLocalStorage<TransactionContext>();
	/** The FIFO lock shared by transactions and queued writes. */
	private readonly writeLock = createWriteLock();
	/**
	 * The write scope of the current async context while it still holds the write lock (a queued write
	 * or a top-level transaction) — nested writes must run inline instead of
	 * queueing on the lock they already own.
	 */
	private readonly writeLockStore = new AsyncLocalStorage<WriteScope>();
	/** Main client with writes routed through `runWrite`; created lazily. */
	private queuedClient: DatabaseType | null = null;

	constructor(path = join(env.ROOT_DIR, env.DB_FILE_NAME), options: DatabaseFactoryOptions = {}) {
		this.path = path;
		this.memoryOverrideKiB = options.totalMemoryKiB;
		this.databaseSizeOverrideBytes = options.databaseSizeBytes;
		this.queryLogger = new DatabaseQueryLogger({
			// Dev always logs; production opts in via APP_SLOW_QUERY_LOG=true while
			// diagnosing storage slowness (warn level, ≥100 ms statements only).
			enabled: options.queryStats === true || env.NODE_ENV === "development" || env.APP_SLOW_QUERY_LOG === "true",
			slowThresholdMs: 100,
		});
		// With secrets provided via env, nothing else creates ROOT_DIR before this
		// constructor runs at import time — a missing directory would surface as a
		// raw SQLITE_CANTOPEN crash instead of a boot-time recovery.
		mkdirSync(dirname(path), { recursive: true });
		this.sqlite = new Database(path);
		this.configureConnection(this.sqlite);
		// The database holds password hashes, session tokens and backup credentials; the journal files follow its mode.
		for (const databasePath of [path, `${path}-wal`, `${path}-shm`]) restrictToOwnerSync(databasePath);
		this.db = drizzle({ client: instrumentSqliteClient(this.sqlite, this.queryLogger), relations, logger: this.queryLogger });
	}

	/**
	 * Applies every pending migration from `src/integrations/drizzle-orm/migrations`. Drizzle
	 * records applied migrations in `__drizzle_migrations`, so this is
	 * idempotent and safe to call on every boot. Must run before any repository
	 * touches the schema (the server calls it first in `setupServer`).
	 *
	 * Returns the total number of migrations recorded as applied.
	 */
	/**
	 * Removes the rows a pending unique index would reject, so its generated migration (which must not be edited)
	 * applies to a database that already holds them. Runs only while the index is missing, so it acts once.
	 * - `playlist_items_playlist_metadata_unique` (1.6.0): a title repeated in one playlist keeps its first position.
	 * - `downloads_*_active_unique` (1.6.0): duplicate waiting/running downloads from the prepare race keep
	 *   their earliest row; later duplicates are cancelled so the history and its released reservation stay.
	 */
	private removeRowsBlockingPendingUniqueIndexes(): void {
		const hasPlaylistItems = this.sqlite.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'playlist_items'").get();
		const hasPlaylistIndex = this.sqlite
			.query("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'playlist_items_playlist_metadata_unique'")
			.get();
		if (hasPlaylistItems && !hasPlaylistIndex) {
			this.sqlite.run(
				"DELETE FROM playlist_items WHERE EXISTS (SELECT 1 FROM playlist_items AS earlier WHERE earlier.playlist_id = playlist_items.playlist_id AND earlier.metadata_id = playlist_items.metadata_id AND earlier.position < playlist_items.position)",
			);
		}

		const hasDownloads = this.sqlite.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'downloads'").get();
		const hasDownloadsIndex = this.sqlite
			.query("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'downloads_profile_media_active_unique'")
			.get();
		if (!hasDownloads || hasDownloadsIndex) return;

		const earlierActive =
			"earlier.status IN ('pending', 'processing') AND (earlier.created_at < downloads.created_at OR (earlier.created_at = downloads.created_at AND earlier.id < downloads.id))";
		this.sqlite.run(
			`UPDATE downloads SET status = 'cancelled' WHERE status IN ('pending', 'processing') AND EXISTS (SELECT 1 FROM downloads AS earlier WHERE earlier.profile_id = downloads.profile_id AND earlier.media_file_id = downloads.media_file_id AND ${earlierActive})`,
		);
		this.sqlite.run(
			`UPDATE downloads SET status = 'cancelled' WHERE status IN ('pending', 'processing') AND EXISTS (SELECT 1 FROM downloads AS earlier WHERE earlier.media_file_id = downloads.media_file_id AND earlier.quality = downloads.quality AND ${earlierActive})`,
		);
	}

	migrate(migrationsFolder = MIGRATIONS_DIR): { applied: number } {
		if (!existsSync(migrationsFolder)) {
			throw new DomainError("internal", `Migrations directory not found: ${migrationsFolder}`, {
				code: "database.migrations_folder_missing",
			});
		}
		this.assertSchemaCompatible(migrationsFolder);

		// `PRAGMA foreign_keys` is a no-op inside a transaction, and the migrator wraps all pending migrations in one.
		// It must be off before the migrator starts: a migration that rebuilds a parent table would otherwise
		// cascade-delete the rows of its children when the old table is dropped.
		this.sqlite.run("PRAGMA foreign_keys = OFF");
		try {
			this.removeRowsBlockingPendingUniqueIndexes();
			runMigrations(this.db, { migrationsFolder });
			// A migration that rebuilds a source table drops its FTS triggers with it; restore them here.
			ensureFtsObjects(this.sqlite);
		} finally {
			this.sqlite.run("PRAGMA foreign_keys = ON");
		}
		// A freshly migrated database can be much larger than the file we opened;
		// mmap_size is per connection, so refresh both without requiring a restart.
		this.refreshMmapSize();
		this.analyzeIfStatisticsMissing();
		// Cheap stats refresh after schema/index changes; a no-op when the planner
		// already has what it needs.
		this.sqlite.run("PRAGMA optimize");

		return { applied: this.countAppliedMigrations() };
	}

	/**
	 * Incremental planner-statistics refresh after a bulk write (e.g. a finished
	 * library scan). `PRAGMA optimize` re-analyses only the tables whose contents
	 * changed enough to matter and is a fast no-op otherwise — a full `ANALYZE`
	 * scans every table and index synchronously and blocks the event loop for
	 * seconds on a large catalog. Both connections are refreshed: bun:sqlite
	 * caches prepared statements per connection, and the transaction connection
	 * would otherwise keep a stale plan (observed as worker-claim cost growing
	 * with backlog). The mmap window is refreshed too: it is otherwise sized
	 * only at open/migrate, so a first scan growing a fresh database would
	 * keep the 64 MiB floor until restart. Finally both page caches are
	 * shrunk: a scan burst leaves them holding clean pages nobody needs
	 * until the next burst, and `shrink_memory` releases only unused
	 * cache cells on its own connection, so no database content changes
	 * and an open transaction on the other connection is undisturbed.
	 */
	optimize(): void {
		this.sqlite.run("PRAGMA optimize");
		this.txSqlite?.run("PRAGMA optimize");
		// Refresh last: a scan can grow the file past the window sized at open
		// (a fresh database keeps the 64 MiB floor until restart), and the
		// optimize runs above may themselves add sqlite_stat1 pages — sizing
		// afterwards maps the final file on both connections.
		this.refreshMmapSize();
		this.sqlite.run("PRAGMA shrink_memory");
		this.txSqlite?.run("PRAGMA shrink_memory");
	}

	/**
	 * Refreshes planner statistics after a bulk write (e.g. a finished library
	 * scan). Both connections are analyzed: bun:sqlite caches prepared statements
	 * per connection, and ANALYZE on one connection does not make the other
	 * re-plan, so a stale plan on the transaction connection would otherwise
	 * persist (observed as worker-claim cost growing with backlog).
	 *
	 * The sample limit bounds each index walk; callers that can yield use
	 * `analyzeChunked()` instead of holding the loop for every table at once
	 * (`media_files` is the one table analyzed in full there — see
	 * `FULL_ANALYZE_TABLE`).
	 */
	analyze(): void {
		this.analyzeConnection(this.sqlite);
		if (this.txSqlite) this.analyzeConnection(this.txSqlite);
	}

	/**
	 * Table-by-table variant for the daily maintenance worker: one statement per
	 * table and connection under the write lock, with a yield between them. A
	 * large catalog therefore blocks the loop for the longest single-table
	 * statement on one connection, not for the whole schema. Statistics still
	 * land on both connections so prepared statements re-plan. Every table
	 * keeps the bounded sample except `media_files`, which is walked in full
	 * (see `FULL_ANALYZE_TABLE`).
	 */
	async analyzeChunked(): Promise<void> {
		for (const table of this.listAnalyzableTables()) {
			const analyzeOn = (connection: Database): void => {
				const analysisLimit = table === FULL_ANALYZE_TABLE ? 0 : ANALYZE_SAMPLE_ROWS;
				this.analyzeConnection(connection, quoteIdentifier(table), analysisLimit);
			};

			// awaits: sequential — yields to the event loop between database writes so requests are not starved
			await this.runWrite(() => {
				analyzeOn(this.sqlite);

				return Promise.resolve();
			});
			await sleep(1);
			const txConnection = this.txSqlite;
			if (txConnection) {
				// awaits: sequential — yields to the event loop between database writes so requests are not starved
				await this.runWrite(() => {
					analyzeOn(txConnection);

					return Promise.resolve();
				});
				await sleep(1);
			}
		}
	}

	private analyzeConnection(connection: Database, table?: string, analysisLimit: number = ANALYZE_SAMPLE_ROWS): void {
		connection.run(`PRAGMA analysis_limit = ${analysisLimit}`);
		try {
			connection.run(table ? `ANALYZE ${table}` : "ANALYZE");
		} finally {
			connection.run("PRAGMA analysis_limit = 0");
		}
	}

	/** User tables (including FTS shadow tables) that a full `ANALYZE` would visit. */
	private listAnalyzableTables(): string[] {
		const rows = this.sqlite.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
		const tables: string[] = [];
		for (const row of rows) {
			if (isRecord(row) && typeof row.name === "string") tables.push(row.name);
		}

		return tables;
	}

	/**
	 * FTS5 `optimize` merges the segment b-trees accumulated by title updates and
	 * deletes, so bm25 search does not walk an ever-growing segment list. Run by
	 * the daily cleanup worker — not on shutdown, where the cost is unbounded.
	 * Each index is merged under the write lock with a yield between them; an FTS
	 * merge is a write and must not wait behind SQLite's own busy handler.
	 */
	async optimizeFts(options: { force?: boolean } = {}): Promise<boolean> {
		// The shadow tables are not in the Drizzle schema: raw SQL is required to
		// read the FTS5 segment ids. Idle indexes already have one merged segment,
		// so skip the three writes until real growth is visible.
		if (!(options.force || this.shouldOptimizeFts())) return false;

		for (const statement of FTS_OPTIMIZE_STATEMENTS) {
			// awaits: sequential — yields to the event loop between database writes so requests are not starved
			await this.runWrite(() => {
				this.sqlite.run(statement);

				return Promise.resolve();
			});
			await sleep(1);
		}

		return true;
	}

	/** Exact FTS5 segment counts, one entry per index. Used by the daily gate and diagnostics. */
	readFtsSegmentCounts(): Record<string, number> {
		const counts: Record<string, number> = {};
		for (const name of FTS_OPTIMIZE_INDEXES) {
			// Raw SQL: FTS5 shadow tables have no Drizzle schema binding.
			const row = this.sqlite.query(`SELECT count(DISTINCT segid) AS count FROM "${name}_idx"`).get();
			counts[name] = isRecord(row) && typeof row.count === "number" ? row.count : 0;
		}

		return counts;
	}

	/** True when at least one index accumulated enough segments to justify a merge. */
	shouldOptimizeFts(): boolean {
		return needsFtsOptimize(this.readFtsSegmentCounts());
	}

	/**
	 * Without `sqlite_stat1` the planner guesses, and on the paginated browse
	 * path it guessed wrong: it picked the type/title index and sorted the
	 * whole result with a TEMP B-TREE instead of walking `metadata_title_id_latest_media_idx`
	 * (measured 0.14 ms vs 0.04 ms at 5k rows, and the gap grows with the
	 * catalog). Existing databases predate the composite indexes, so give them
	 * statistics once; fresh databases are analyzed after seeding by the callers
	 * that write bulk data. `PRAGMA optimize` on shutdown keeps them fresh.
	 */
	private analyzeIfStatisticsMissing(): void {
		const stats = this.sqlite.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_stat1'").get();
		if (stats) return;

		// Same bounded sample as the other analyze paths: a full ANALYZE of an
		// existing large catalog blocked boot for hundreds of milliseconds.
		// (The daily chunked pass later refreshes media_files in full.)
		this.analyzeConnection(this.sqlite);
	}

	/** Number of migrations recorded as applied; 0 when the journal does not exist yet. */
	countAppliedMigrations(): number {
		if (!this.hasMigrationsJournal()) return 0;

		const row: unknown = this.sqlite.query(`SELECT count(*) AS count FROM ${MIGRATIONS_TABLE_NAME}`).get();
		if (!isRecord(row) || typeof row.count !== "number") return 0;

		return row.count;
	}

	private hasMigrationsJournal(): boolean {
		return this.sqlite.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(MIGRATIONS_TABLE_NAME) !== null;
	}

	/** Migration folder names shipped with this build, in the order the migrator applies them. */
	getKnownMigrationTags(migrationsFolder = MIGRATIONS_DIR): string[] {
		return readdirSync(migrationsFolder, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && existsSync(join(migrationsFolder, entry.name, "migration.sql")))
			.map((entry) => entry.name)
			.toSorted();
	}

	/** Migration tags recorded in the journal, in apply order. Legacy rows without a name carry no tag. */
	getAppliedMigrationTags(): string[] {
		if (!this.hasMigrationsJournal()) return [];

		const rows: unknown = this.sqlite.query(`SELECT name FROM ${MIGRATIONS_TABLE_NAME} ORDER BY id`).all();
		if (!Array.isArray(rows)) return [];

		const tags: string[] = [];
		for (const row of rows) {
			if (isRecord(row) && typeof row.name === "string" && row.name.length > 0) tags.push(row.name);
		}

		return tags;
	}

	/** Known tags and how many the database has recorded as applied. */
	getMigrationStatus(migrationsFolder = MIGRATIONS_DIR): { tags: string[]; applied: number } {
		return { tags: this.getKnownMigrationTags(migrationsFolder), applied: this.countAppliedMigrations() };
	}

	/**
	 * A database may carry migrations from a newer build. Drizzle ignores those journal rows and would run older
	 * migrations on top of a newer schema, so refuse before changing anything.
	 */
	assertSchemaCompatible(migrationsFolder = MIGRATIONS_DIR): void {
		const known = new Set(this.getKnownMigrationTags(migrationsFolder));
		const unknownTags = this.getAppliedMigrationTags().filter((tag) => !known.has(tag));
		if (unknownTags.length === 0) return;

		throw new DomainError("internal", `Database schema is newer than this build: unknown migration tags ${unknownTags.join(", ")}`, {
			code: "database.schema_newer",
			params: { unknownTags: unknownTags.join(", "), unknownTagCount: unknownTags.length },
			details: { unknownTags },
		});
	}

	getClient({ tx }: { tx?: DatabaseTransaction | undefined } = {}): DatabaseTransaction {
		if (tx) return tx;

		// Inside a transaction every statement belongs to it: the transaction
		// connection sees its own uncommitted writes and never waits on itself.
		if (this.currentTransaction()) return this.getTransactionDrizzle();

		this.queuedClient ??= createQueuedWriteClient(this.db, {
			runWrite: (write) => this.runWrite(write),
			tryClaimWriteLock: () => this.writeLock.tryClaim(),
		});

		return this.queuedClient;
	}

	private getTransactionClient(): Database {
		if (!this.txSqlite) {
			this.txSqlite = new Database(this.path);
			this.configureConnection(this.txSqlite);
		}

		return this.txSqlite;
	}

	private getTransactionDrizzle(): DatabaseType {
		const client = this.getTransactionClient();
		this.txDb ??= drizzle({ client: instrumentSqliteClient(client, this.queryLogger), relations, logger: this.queryLogger });

		return this.txDb;
	}

	/**
	 * Enables per-statement counting after construction (statement-count audits:
	 * the `query-count` suite). The timing proxy is only wired at construction,
	 * so this counts statements without distorting the measured milliseconds.
	 */
	enableQueryStats(): void {
		this.queryLogger.setEnabled(true);
	}

	/** Statements executed since the last reset (benchmarks/audits only). */
	getQueryStats(): { queryCount: number; slowQueryCount: number } {
		return this.queryLogger.getStats();
	}

	resetQueryStats(): void {
		this.queryLogger.resetStats();
	}

	async transaction<T>(callback: (tx: DatabaseTransaction) => Promise<T>, options: DatabaseTransactionOptions = {}): Promise<T> {
		const currentStore = this.currentTransaction();
		// The callback client: transaction connection while its scope is open, and
		// the queued main client (via `getClient()` with no open scope) after it
		// closes, so a detached continuation holding the explicit `tx` queues.
		const wrapTx = (txScope: WriteScope) => wrapClientByScope(this.getTransactionDrizzle(), txScope, () => this.getClient());

		if (currentStore) {
			const depth = currentStore.depth + 1;
			const savepoint = `sp_${depth}`;
			const txClient = this.getTransactionClient();
			txClient.run(`SAVEPOINT ${savepoint}`);

			try {
				const result = await this.als.run({ depth, scope: currentStore.scope }, () => callback(wrapTx(currentStore.scope)));
				txClient.run(`RELEASE SAVEPOINT ${savepoint}`);

				return result;
			} catch (error) {
				try {
					txClient.run(`ROLLBACK TO SAVEPOINT ${savepoint}`);
					txClient.run(`RELEASE SAVEPOINT ${savepoint}`);
				} catch {
					// Savepoint may have been invalidated by SQLite
				}

				throw error;
			}
		}

		const holdsWriteLock = this.holdsWriteLock();
		const scope: WriteScope = { open: true };
		let releaseLock: (() => void) | undefined;
		if (!holdsWriteLock) {
			releaseLock = await this.writeLock.acquire(options.signal);
		}
		try {
			// Opening/configuring the transaction connection can throw (EMFILE,
			// ENOSPC, SQLITE_CANTOPEN). It must happen inside the try, or the write
			// lock acquired above is never released and every later write waits.
			const txClient = this.getTransactionClient();

			// `immediate` takes the write lock up front so busy_timeout can wait for
			// it. Use it for write-heavy transactions: a deferred BEGIN only locks on
			// the first write, and SQLite refuses to upgrade a transaction that
			// already read a snapshot once another connection wrote — failing
			// immediately with SQLITE_BUSY_SNAPSHOT (this broke concurrent library
			// scans). Queued writes share the same JS lock, so this is defense in
			// depth rather than a requirement.
			txClient.run(options.immediate ? "BEGIN IMMEDIATE" : "BEGIN");
			try {
				const result = await this.writeLockStore.run(scope, () => this.als.run({ depth: 1, scope }, () => callback(wrapTx(scope))));
				txClient.run("COMMIT");

				return result;
			} catch (error) {
				try {
					txClient.run("ROLLBACK");
				} catch {
					// Transaction may have already been rolled back by SQLite
				}

				throw error;
			}
		} finally {
			scope.open = false;
			releaseLock?.();
		}
	}

	/**
	 * Runs a standalone write under the same in-process lock as transactions.
	 *
	 * `bun:sqlite` is synchronous: a main-connection write that hits an open
	 * transaction's write lock busy-waits ON the event loop (`busy_timeout`),
	 * which also prevents that transaction's async callback from ever finishing —
	 * a deadlock that froze the loop for seconds and tripped Server Rescue.
	 * Queuing here instead makes the writer wait in JS, not in SQLite.
	 *
	 * Reentrant: a nested write (or a write inside a transaction) already owns
	 * the lock and runs inline.
	 */
	async runWrite<T>(write: () => Promise<T>): Promise<T> {
		if (this.holdsWriteLock()) return await write();

		const releaseLock = this.writeLock.tryClaim() ?? (await this.writeLock.acquire());
		const scope: WriteScope = { open: true };

		try {
			return await this.writeLockStore.run(scope, write);
		} finally {
			scope.open = false;
			releaseLock();
		}
	}

	/** The open transaction of the current async context; a closed one is a leftover and is ignored. */
	private currentTransaction(): TransactionContext | undefined {
		const store = this.als.getStore();

		return store?.scope.open ? store : undefined;
	}

	/** Whether the current async context still owns the write lock, so nested writes run inline. */
	private holdsWriteLock(): boolean {
		return this.writeLockStore.getStore()?.open === true;
	}

	/**
	 * Runs `VACUUM INTO` in a short-lived child process on its own connection.
	 * bun:sqlite is synchronous on the calling thread, so doing this in-process
	 * froze the whole event loop (playback included) for the entire DB rewrite.
	 */
	async backup(targetPath: string): Promise<void> {
		const escapedTarget = targetPath.replaceAll("'", "''");
		const { exitCode, stderr } = await this.runChildScript([`db.run(${JSON.stringify(`VACUUM INTO '${escapedTarget}'`)});`], {
			busyTimeoutMs: 15_000,
			timeoutMs: DATABASE_BACKUP_TIMEOUT_MS,
		});
		if (exitCode !== 0) {
			// stderr stays in the message for the server log; the response carries only the code and exit status.
			throw new DomainError("internal", `Database backup failed (exit ${exitCode}): ${stderr.trim()}`, {
				code: "database.backup_failed",
				params: { exitCode },
			});
		}
	}

	/**
	 * SQLite's quick consistency check, in a child process. `PRAGMA quick_check`
	 * scans the whole database synchronously; running it on the live connection
	 * froze HTTP, WebSocket and playback for the duration.
	 */
	async quickCheck(timeoutMs = DATABASE_CHECK_TIMEOUT_MS): Promise<string[]> {
		const { exitCode, stdout, stderr } = await this.runChildScript(
			['const rows = db.query("PRAGMA quick_check").all();', "console.log(JSON.stringify(rows.map((row) => row.quick_check)));"],
			{ busyTimeoutMs: 5_000, timeoutMs },
		);

		if (exitCode !== 0) {
			throw new DomainError("internal", `Database integrity check failed (exit ${exitCode}): ${stderr.trim()}`, {
				code: "database.integrity_check_failed",
				params: { exitCode },
			});
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(stdout);
		} catch (error) {
			throw new DomainError("internal", "Database integrity check returned an unreadable payload", {
				cause: error,
				code: "database.integrity_check_invalid",
			});
		}

		if (!(Array.isArray(parsed) && parsed.every((message): message is string => typeof message === "string"))) {
			throw new DomainError("internal", "Database integrity check returned an unexpected payload", {
				code: "database.integrity_check_invalid",
			});
		}

		return parsed;
	}

	/**
	 * Checks an uploaded backup in the same child-process helper as the live
	 * check: `quick_check` and the migration journal are both SQLite reads that
	 * would freeze the loop for the whole scan. Any failure — corrupt file,
	 * timeout, unreadable output — is reported as `false`, matching the old
	 * repository contract that swallowed every open/read error.
	 */
	async verifyBackup(path: string): Promise<boolean> {
		let result: { exitCode: number; stdout: string; stderr: string };
		try {
			result = await this.runChildScript(
				[
					'const checks = db.query("PRAGMA quick_check").all();',
					`const journal = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(${JSON.stringify(MIGRATIONS_TABLE_NAME)});`,
					'console.log(JSON.stringify({ ok: checks.length === 1 && checks[0]?.quick_check === "ok" && journal !== null }));',
				],
				{ busyTimeoutMs: 5_000, timeoutMs: DATABASE_CHECK_TIMEOUT_MS, dbPath: path, readonly: true },
			);
		} catch {
			return false;
		}

		if (result.exitCode !== 0) return false;

		let parsed: unknown;
		try {
			parsed = JSON.parse(result.stdout);
		} catch {
			return false;
		}

		return isRecord(parsed) && parsed.ok === true;
	}

	/**
	 * Runs `work` against a database in a short-lived Bun child process with its
	 * own connection. Both maintenance paths use it: the work is synchronous
	 * SQLite, which would otherwise block the event loop for its full duration.
	 * Callers pass another path (and read-only mode) when checking a backup.
	 */
	private async runChildScript(
		work: string[],
		{
			busyTimeoutMs,
			timeoutMs,
			dbPath = this.path,
			readonly = false,
		}: { busyTimeoutMs: number; timeoutMs: number; dbPath?: string; readonly?: boolean },
	): Promise<{ exitCode: number; stdout: string; stderr: string }> {
		const script = [
			'import { Database } from "bun:sqlite";',
			`const db = new Database(${JSON.stringify(dbPath)}${readonly ? ", { readonly: true }" : ""});`,
			"try {",
			`	db.run("PRAGMA busy_timeout = ${busyTimeoutMs}");`,
			...work.map((line) => `	${line}`),
			"} finally {",
			"	db.close();",
			"}",
		].join("\n");

		const proc = Bun.spawn({
			cmd: [process.execPath, "-e", script],
			// A debugger attached to the server (BUN_INSPECT*) would make the child try to listen on the same inspector socket and exit.
			env: Object.fromEntries(Object.entries(Bun.env).filter(([name]) => !name.startsWith("BUN_INSPECT"))),
			stdout: "pipe",
			stderr: "pipe",
			timeout: timeoutMs,
			killSignal: "SIGKILL",
			maxBuffer: 16 * MIB,
		});
		try {
			// Bun's spawn timeout kills the child, but a process stuck in uninterruptible
			// I/O never closes its pipes and the await would otherwise never settle.
			const [stdout, stderr, exitCode] = await withTimeout(
				Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]),
				timeoutMs,
				"SQLite child process",
			);

			return { exitCode, stdout, stderr };
		} catch (error) {
			proc.kill();
			throw error;
		}
	}

	shutdown() {
		if (this.closed) return;

		// Queued writers reject now instead of waiting out the shutdown timer.
		this.writeLock.close();

		try {
			// SQLite's recommended shutdown hook: refreshes statistics for tables
			// whose data changed enough to make the current stats misleading.
			this.sqlite.run("PRAGMA optimize");
		} catch {
			// Never block shutdown on an optimization failure.
		}

		// Both connections are attempted even when the first close fails; `closed` is set only
		// after both succeed, so a failed shutdown can be retried instead of abandoning one.
		try {
			this.sqlite.close();
		} finally {
			this.txSqlite?.close();
		}
		this.closed = true;
	}

	private configureConnection(connection: Database) {
		connection.run("PRAGMA foreign_keys = ON");
		connection.run("PRAGMA journal_mode = WAL");
		connection.run("PRAGMA synchronous = NORMAL");
		connection.run("PRAGMA busy_timeout = 5000");
		connection.run(`PRAGMA threads = ${WORKER_THREADS}`);
		// Page cache scales with the machine: ~1.25% of RAM, 16-128 MiB per
		// connection (2 MiB read of /proc/meminfo is not needed — MemTotal only).
		connection.run(`PRAGMA cache_size = -${this.resolvePageCacheKiB()}`);
		connection.run(`PRAGMA mmap_size = ${this.resolveMmapSizeBytes()}`);
		connection.run(`PRAGMA temp_store = ${this.resolveTempStore()}`);
		connection.run("PRAGMA wal_autocheckpoint = 1000");
		// Bound the -wal file after checkpoints during long write bursts
		// (e.g. thousand-file library ingests).
		connection.run("PRAGMA journal_size_limit = 67108864");
	}

	/** Total RAM in KiB, with the test override applied. */
	private totalMemoryKiB(): number | undefined {
		return this.memoryOverrideKiB ?? getTotalMemoryKiB();
	}

	/** 1.25% of total RAM in KiB, clamped to 16-128 MiB (per connection). */
	private resolvePageCacheKiB(): number {
		return pageCacheKiBForMemoryKiB(this.totalMemoryKiB());
	}

	/** Temp B-trees spill to disk on low-RAM hosts so a big sort cannot OOM them. */
	private resolveTempStore(): "MEMORY" | "FILE" {
		const totalKiB = this.totalMemoryKiB();

		return totalKiB !== undefined && totalKiB > LOW_MEMORY_KIB ? "MEMORY" : "FILE";
	}

	/** Main database file size in bytes, with the test override applied. */
	private databaseSizeBytes(): number {
		if (this.databaseSizeOverrideBytes !== undefined) return this.databaseSizeOverrideBytes;

		const pageCount = this.readPragmaNumber(this.sqlite, "page_count");
		const pageSize = this.readPragmaNumber(this.sqlite, "page_size");

		return pageCount * pageSize;
	}

	private readPragmaNumber(connection: Database, name: string): number {
		const row: unknown = connection.query(`PRAGMA ${name}`).get();
		const value = isRecord(row) ? Object.values(row)[0] : undefined;

		return typeof value === "number" ? value : 0;
	}

	/** Reapply the database-size-aware mmap to both connections after the file grows or is replaced. */
	refreshMmapSize(): void {
		const mmapSize = this.resolveMmapSizeBytes();
		this.sqlite.run(`PRAGMA mmap_size = ${mmapSize}`);
		this.txSqlite?.run(`PRAGMA mmap_size = ${mmapSize}`);
	}

	/**
	 * Map the whole database plus 10% headroom when RAM allows, capped at 2 GiB
	 * and an eighth of installed RAM. Small hosts keep a 64 MiB window so a
	 * large catalog cannot reserve address space they do not have.
	 */
	private resolveMmapSizeBytes(): number {
		const totalKiB = this.totalMemoryKiB();
		if (totalKiB === undefined || totalKiB <= LOW_MEMORY_KIB) return MIN_MMAP_BYTES;

		const ramCapBytes = Math.max(Math.floor((totalKiB * KIB) / 8), MIN_MMAP_BYTES);
		const maxBytes = Math.min(MAX_MMAP_BYTES, ramCapBytes);
		const desiredBytes = Math.floor(Math.max(this.databaseSizeBytes() * MMAP_DB_SIZE_FACTOR, MIN_MMAP_BYTES));

		return clamp(desiredBytes, MIN_MMAP_BYTES, maxBytes);
	}
}

export const databaseFactory = new DatabaseFactory();
