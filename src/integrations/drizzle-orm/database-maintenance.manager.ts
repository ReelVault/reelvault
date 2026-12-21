import type { Database } from "bun:sqlite";
import { rm, stat, statfs } from "node:fs/promises";
import { dirname } from "node:path";

import { sleep } from "bun";

import { PromiseTimeoutError, withTimeout } from "@/utils/async/promise.utils";
import { MIB } from "@/utils/bytes/bytes.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { restrictToOwnerSync } from "@/utils/filesystem/file.utils";
import { isRecord } from "@/utils/types/type.utils";

import { MIGRATIONS_TABLE_NAME } from "./constants/migrations.constants";
import type { SqliteConnection } from "./database-connection.connection";
import type { MaintenanceReply, MaintenanceTask } from "./database-maintenance.worker";
import type { WriteCoordinator } from "./database-write.coordinator";
import { FTS_OPTIMIZE_INDEXES, needsFtsOptimize } from "./fts-optimize.utils";

/**
 * SQLite samples an index instead of walking every row when `ANALYZE` runs with
 * a limit set. A full analyze holds the event loop for seconds on a large
 * catalog; 1,000 rows per index keeps the statistics representative while
 * bounding the synchronous statement. Reset to 0 afterwards so an explicit
 * full analyze elsewhere is unaffected.
 */
const ANALYZE_SAMPLE_ROWS = 1_000;

/**
 * The tables `analyzeChunked` analyzes in full (no sample limit); every other
 * table keeps the 1,000-row sample. The sampled walk extrapolates from a
 * prefix of the index, which misleads whenever the leading column clusters
 * the table:
 *
 * - media_files: the library-leading indexes are sorted by library_id, so the
 *   sample sits inside the first library. On the real catalog (19,052 files in
 *   4 libraries) sqlite_stat1 read 1,001 rows per library against the true
 *   4,763 average, understating library selectivity ~4.7x when the planner
 *   weighs the library indexes against the created_at ones. Measured on that
 *   catalog: the full walk is ~17 ms vs ~5 ms sampled, and every library-page
 *   plan is unchanged.
 * - metadata: the type-leading indexes start every sample inside the first
 *   type. On the real catalog (5,102 titles in 2 types) sqlite_stat1 read 656
 *   rows per type against the true 2,551, so the type-filtered recentlyAdded
 *   browse picked the type index + TEMP B-TREE instead of the covering
 *   `metadata_latest_media_id_type_idx` (1.59 ms vs 0.39-0.51 ms after the
 *   full walk, which costs ~10-11 ms vs ~6 ms sampled once a day).
 *
 * `analyzeChunked` yields between tables, so a full walk here bounds the
 * single-statement stall to one table.
 */
const FULL_ANALYZE_TABLES = new Set(["media_files", "metadata"]);

/** Base deadline for the out-of-process SQLite consistency check; large files get extra time per MiB. */
const DATABASE_CHECK_TIMEOUT_MS = 60_000;
const DATABASE_CHECK_TIMEOUT_PER_MIB_MS = 250;
const DATABASE_CHECK_TIMEOUT_MAX_MS = 30 * 60_000;

/** A multi-GiB backup on a slow disk must not be deleted as corrupt because a fixed one-minute check expired. */
export function databaseCheckTimeoutMs(sizeBytes: number): number {
	const sizeMiB = Math.ceil(Math.max(0, sizeBytes) / MIB);

	return Math.min(DATABASE_CHECK_TIMEOUT_MS + sizeMiB * DATABASE_CHECK_TIMEOUT_PER_MIB_MS, DATABASE_CHECK_TIMEOUT_MAX_MS);
}
/** `VACUUM INTO` rewrites the whole database; give a large library a generous but finite window. */
const DATABASE_BACKUP_TIMEOUT_MS = 10 * 60_000;
/** Headroom the target volume must have beyond the copied bytes: 10% or 16 MiB, whichever is larger. */
const DATABASE_BACKUP_FREE_SPACE_MIN_MARGIN_BYTES = 16 * MIB;
const DATABASE_BACKUP_FREE_SPACE_RATIO = 0.1;
/** SQLite's default page size, which this server never overrides. */
const SQLITE_PAGE_SIZE_BYTES = 4096;
/** Each WAL frame is one page plus a 24-byte frame header. */
const WAL_FRAME_HEADER_BYTES = 24;

/**
 * WAL bytes a pending schema migration can reserve. Every pending migration
 * runs in one transaction, so SQLite cannot checkpoint until it commits and
 * the WAL grows with every written page. Counting one frame per page of the
 * database (page + 24-byte header) covers a migration that rewrites every
 * existing page once. It is a sizing bound, not a hard worst case: a page
 * spilled from the cache and rewritten can occupy more than one frame, and a
 * table rebuild can grow the database while it runs. On the 1.06 GB catalog
 * the measured peak was ~226 MiB (22%), so the bound keeps >4x margin for the
 * current migration set.
 */
export function migrationWalHeadroomBytes(sourceBytes: number, pageSize = SQLITE_PAGE_SIZE_BYTES): number {
	const pageBytes = Math.max(512, pageSize);
	const pages = Math.ceil(Math.max(0, sourceBytes) / pageBytes);

	return pages * (pageBytes + WAL_FRAME_HEADER_BYTES);
}

/** Free bytes a backup target volume needs for a database of `sourceBytes`, plus optional extra headroom. */
export function minimumBackupFreeBytes(sourceBytes: number, extraHeadroomBytes = 0): number {
	return (
		sourceBytes +
		Math.max(DATABASE_BACKUP_FREE_SPACE_MIN_MARGIN_BYTES, Math.ceil(Math.max(0, sourceBytes) * DATABASE_BACKUP_FREE_SPACE_RATIO)) +
		Math.max(0, extraHeadroomBytes)
	);
}

/** What one backup needs from each volume it touches. */
export interface BackupFreeSpaceRequirement {
	/** Bytes the backup target volume must have free. */
	targetBytes: number;
	/** WAL reserve the database volume must have free, when it is a separate volume. */
	databaseBytes: number;
}

/**
 * Splits the free-space need between the backup target and the database
 * volume. A pending schema migration runs one transaction after the snapshot
 * and its WAL grows beside the database: on the same volume the snapshot and
 * the WAL must fit together, on separate volumes each volume covers its own
 * share.
 */
export function backupFreeSpaceRequirement(
	sourceBytes: number,
	migrationPending: boolean,
	sharesVolume: boolean,
	pageSize = SQLITE_PAGE_SIZE_BYTES,
): BackupFreeSpaceRequirement {
	const walHeadroomBytes = migrationPending ? migrationWalHeadroomBytes(sourceBytes, pageSize) : 0;

	return {
		targetBytes: minimumBackupFreeBytes(sourceBytes, sharesVolume ? walHeadroomBytes : 0),
		databaseBytes: migrationPending && !sharesVolume ? walHeadroomBytes : 0,
	};
}

/** FTS5's special `optimize` insert cannot be expressed through Drizzle; the names come from the fixed index list. */
const FTS_OPTIMIZE_STATEMENTS: readonly string[] = FTS_OPTIMIZE_INDEXES.map((name) => `INSERT INTO ${name}(${name}) VALUES('optimize')`);

/** SQLite identifiers are double-quoted; an embedded quote is doubled. */
function quoteIdentifier(identifier: string): string {
	return `"${identifier.replaceAll('"', '""')}"`;
}

export interface DatabaseMaintenanceDependencies {
	connection: SqliteConnection;
	writeCoordinator: WriteCoordinator;
	/** Test seam: free bytes on the volume holding a backup target. */
	readFreeBytes?: ((path: string) => Promise<number>) | undefined;
	/** Test seam: the worker running maintenance off the event loop; the default spawns the real one. */
	createWorker?: (() => MaintenanceWorker) | undefined;
}

/** The slice of `Worker` a maintenance run drives, so a test can drive its reply and failure paths. */
export interface MaintenanceWorker {
	postMessage(message: MaintenanceTask): void;
	terminate(): void;
	addEventListener(type: "message", listener: (event: MessageEvent<MaintenanceReply>) => void): void;
	addEventListener(type: "error", listener: (event: ErrorEvent) => void): void;
}

/**
 * The worker is embedded in the executable, so it runs in a compiled build too.
 * A child process was the alternative, but in a standalone executable
 * `process.execPath` is the server itself: spawning it with a script argument
 * re-ran the whole server instead of the script.
 */
function createMaintenanceWorker(): MaintenanceWorker {
	return new Worker(new URL("./database-maintenance.worker.ts", import.meta.url).href, { name: "database-maintenance" });
}

/**
 * Out-of-request database upkeep: planner-statistics refreshes (`ANALYZE`,
 * sampled or chunked, plus `PRAGMA optimize`), the FTS5 segment merge, and
 * the out-of-process backup / consistency checks that would freeze the
 * event loop if run on a live connection.
 */
export class DatabaseMaintenance {
	private readonly connection: SqliteConnection;
	private readonly writeCoordinator: WriteCoordinator;
	private readonly readFreeBytes: ((path: string) => Promise<number>) | undefined;
	private readonly createWorker: () => MaintenanceWorker;

	constructor(dependencies: DatabaseMaintenanceDependencies) {
		this.connection = dependencies.connection;
		this.writeCoordinator = dependencies.writeCoordinator;
		this.readFreeBytes = dependencies.readFreeBytes;
		this.createWorker = dependencies.createWorker ?? createMaintenanceWorker;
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
		this.connection.sqlite.run("PRAGMA optimize");
		this.connection.existingTransactionConnection()?.run("PRAGMA optimize");
		// Refresh last: a scan can grow the file past the window sized at open
		// (a fresh database keeps the 64 MiB floor until restart), and the
		// optimize runs above may themselves add sqlite_stat1 pages — sizing
		// afterwards maps the final file on both connections.
		this.connection.refreshMmapSize();
		this.connection.sqlite.run("PRAGMA shrink_memory");
		this.connection.existingTransactionConnection()?.run("PRAGMA shrink_memory");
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
	 * (`media_files` and `metadata` are analyzed in full there — see
	 * `FULL_ANALYZE_TABLES`).
	 */
	analyze(): void {
		this.analyzeConnection(this.connection.sqlite);
		const txConnection = this.connection.existingTransactionConnection();
		if (txConnection) this.analyzeConnection(txConnection);
	}

	/**
	 * Table-by-table variant for the daily maintenance worker: one statement per
	 * table and connection under the write lock, with a yield between them. A
	 * large catalog therefore blocks the loop for the longest single-table
	 * statement on one connection, not for the whole schema. Statistics still
	 * land on both connections so prepared statements re-plan. Every table
	 * keeps the bounded sample except the `FULL_ANALYZE_TABLES` entries, which
	 * are walked in full (see `FULL_ANALYZE_TABLES`).
	 */
	async analyzeChunked(): Promise<void> {
		for (const table of this.listAnalyzableTables()) {
			const analyzeOn = (connection: Database): void => {
				const analysisLimit = FULL_ANALYZE_TABLES.has(table) ? 0 : ANALYZE_SAMPLE_ROWS;
				this.analyzeConnection(connection, quoteIdentifier(table), analysisLimit);
			};

			// awaits: sequential — yields to the event loop between database writes so requests are not starved
			await this.writeCoordinator.runWrite(() => {
				analyzeOn(this.connection.sqlite);

				return Promise.resolve();
			});
			await sleep(1);
			const txConnection = this.connection.existingTransactionConnection();
			if (txConnection) {
				// awaits: sequential — yields to the event loop between database writes so requests are not starved
				await this.writeCoordinator.runWrite(() => {
					analyzeOn(txConnection);

					return Promise.resolve();
				});
				await sleep(1);
			}
		}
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
			await this.writeCoordinator.runWrite(() => {
				this.connection.sqlite.run(statement);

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
			const row = this.connection.sqlite.query(`SELECT count(DISTINCT segid) AS count FROM ${quoteIdentifier(`${name}_idx`)}`).get();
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
	analyzeIfStatisticsMissing(): void {
		const stats = this.connection.sqlite.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_stat1'").get();
		if (stats) return;

		// Same bounded sample as the other analyze paths: a full ANALYZE of an
		// existing large catalog blocked boot for hundreds of milliseconds.
		// (The daily chunked pass later refreshes the full-analyze tables.)
		this.analyzeConnection(this.connection.sqlite);
	}

	/**
	 * Runs `VACUUM INTO` in a short-lived child process on its own connection.
	 * bun:sqlite is synchronous on the calling thread, so doing this in-process
	 * froze the whole event loop (playback included) for the entire DB rewrite.
	 * `migrationPending` reserves room for the WAL a schema migration will grow
	 * right after this snapshot (see {@link migrationWalHeadroomBytes}).
	 */
	async backup(targetPath: string, options: { migrationPending?: boolean } = {}): Promise<void> {
		// A pre-existing target makes VACUUM INTO fail without touching it; never delete it as a partial.
		const [existedBefore] = await Promise.all([
			stat(targetPath).then(
				() => true,
				() => false,
			),
			this.assertBackupFreeSpace(targetPath, options.migrationPending === true),
		]);
		let reply: MaintenanceReply;
		try {
			reply = await this.runWorkerTask(
				{ kind: "vacuumInto", dbPath: this.connection.path, targetPath, busyTimeoutMs: 15_000 },
				DATABASE_BACKUP_TIMEOUT_MS,
			);
		} catch (error) {
			if (!existedBefore) await this.removePartialBackupFile(targetPath);
			throw error;
		}
		if (!reply.ok) {
			if (!existedBefore) await this.removePartialBackupFile(targetPath);
			// The worker's error stays in the message for the server log; the response carries only the code.
			throw new DomainError("internal", `Database backup failed: ${reply.error}`, { code: "database.backup_failed" });
		}
		// A backup is a full copy of the database, secrets included. `VACUUM INTO`
		// creates it with the umask mode (typically 0644), so every caller - API,
		// migrations, CLI - gets an owner-only file from this one primitive.
		restrictToOwnerSync(targetPath);
	}

	/**
	 * Refuses a snapshot the target volume cannot hold before a full read/write pass fills it.
	 * A pending schema migration also reserves its WAL headroom: the WAL grows beside the
	 * database file, which may be a different volume than the backup target, so each volume
	 * is checked for what lands on it (both together when they are the same volume).
	 * A volume whose free space cannot be read here is left to `VACUUM INTO`'s own failure.
	 */
	private async assertBackupFreeSpace(targetPath: string, migrationPending: boolean): Promise<void> {
		let sourceBytes: number;
		let targetFreeBytes: number;
		let sharesVolume: boolean;
		let databaseFreeBytes: number | null = null;
		try {
			const [sourceStats, targetStats, targetFree] = await Promise.all([
				stat(this.connection.path),
				stat(dirname(targetPath)),
				this.readTargetFreeBytes(targetPath),
			]);
			sourceBytes = sourceStats.size;
			targetFreeBytes = targetFree;
			// Same device, not the same directory: a backups folder nested elsewhere still shares the disk.
			sharesVolume = targetStats.dev === sourceStats.dev;
			if (migrationPending && !sharesVolume) databaseFreeBytes = await this.readTargetFreeBytes(this.connection.path);
		} catch {
			return;
		}
		// The WAL is written next to the database. When the backup target is the same
		// volume, the snapshot and the WAL must fit together.
		const requirement = backupFreeSpaceRequirement(sourceBytes, migrationPending, sharesVolume, this.readPageSize());
		if (targetFreeBytes < requirement.targetBytes) {
			throw new DomainError("internal", "Not enough free disk space for the database backup", {
				code: "database.backup_failed",
				params: { reason: "insufficient_disk_space", requiredBytes: requirement.targetBytes, availableBytes: targetFreeBytes },
			});
		}
		if (databaseFreeBytes === null || requirement.databaseBytes === 0 || databaseFreeBytes >= requirement.databaseBytes) return;

		throw new DomainError("internal", "Not enough free disk space for the migration WAL", {
			code: "database.backup_failed",
			params: {
				reason: "insufficient_disk_space",
				volume: "database",
				requiredBytes: requirement.databaseBytes,
				availableBytes: databaseFreeBytes,
			},
		});
	}

	/** The database's page size: a WAL frame is one page plus its header. */
	private readPageSize(): number {
		const row: unknown = this.connection.sqlite.query("PRAGMA page_size").get();

		return isRecord(row) && typeof row.page_size === "number" && row.page_size > 0 ? row.page_size : SQLITE_PAGE_SIZE_BYTES;
	}

	private async readTargetFreeBytes(targetPath: string): Promise<number> {
		if (this.readFreeBytes) return await this.readFreeBytes(dirname(targetPath));

		const stats = await statfs(dirname(targetPath));

		return stats.bavail * stats.bsize;
	}

	/** A killed or failed `VACUUM INTO` can leave a partial file and its rollback journal behind. */
	private async removePartialBackupFile(targetPath: string): Promise<void> {
		await Promise.all([rm(targetPath, { force: true }), rm(`${targetPath}-journal`, { force: true })]).catch(() => {
			// Best-effort cleanup: the backup already failed with the original error.
		});
	}

	/**
	 * SQLite's quick consistency check, in a child process. `PRAGMA quick_check`
	 * scans the whole database synchronously; running it on the live connection
	 * froze HTTP, WebSocket and playback for the duration.
	 */
	async quickCheck(timeoutMs = DATABASE_CHECK_TIMEOUT_MS): Promise<string[]> {
		let reply: MaintenanceReply;
		try {
			reply = await this.runWorkerTask({ kind: "quickCheck", dbPath: this.connection.path, busyTimeoutMs: 5_000 }, timeoutMs);
		} catch (error) {
			throw new DomainError("internal", "Database integrity check failed", { cause: error, code: "database.integrity_check_failed" });
		}

		if (!reply.ok) {
			throw new DomainError("internal", `Database integrity check failed: ${reply.error}`, {
				code: "database.integrity_check_failed",
			});
		}

		if (!reply.messages.every((message): message is string => typeof message === "string")) {
			throw new DomainError("internal", "Database integrity check returned an unexpected payload", {
				code: "database.integrity_check_invalid",
			});
		}

		return reply.messages;
	}

	/**
	 * Checks an uploaded backup in the same child-process helper as the live
	 * check: `quick_check` and the migration journal are both SQLite reads that
	 * would freeze the loop for the whole scan. A corrupt, unreadable or
	 * incorrectly structured backup answers `false`; a verification timeout
	 * throws `database.integrity_check_failed` so callers do not mistake a slow
	 * but valid backup for corruption.
	 */
	async verifyBackup(path: string, options: { requireMigrationsJournal?: boolean } = {}): Promise<boolean> {
		const requireMigrationsJournal = options.requireMigrationsJournal !== false;
		const sizeBytes = await stat(path)
			.then((stats) => stats.size)
			.catch(() => 0);
		let reply: MaintenanceReply;
		try {
			reply = await this.runWorkerTask(
				{
					kind: "verifyBackup",
					dbPath: path,
					busyTimeoutMs: 5_000,
					migrationsTable: requireMigrationsJournal ? MIGRATIONS_TABLE_NAME : null,
				},
				databaseCheckTimeoutMs(sizeBytes),
			);
		} catch (error) {
			if (error instanceof PromiseTimeoutError) {
				throw new DomainError("internal", "SQLite backup verification timed out", {
					code: "database.integrity_check_failed",
					cause: error,
				});
			}

			return false;
		}

		if (!reply.ok) return false;

		// A journal that was asked for but not found is a backup of a database
		// this build cannot migrate; a healthy quick check alone is not enough.
		const journalOk = reply.migrationsJournal !== false;

		return reply.messages.length === 1 && reply.messages[0] === "ok" && journalOk;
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
		const rows = this.connection.sqlite.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
		const tables: string[] = [];
		for (const row of rows) {
			if (isRecord(row) && typeof row.name === "string") tables.push(row.name);
		}

		return tables;
	}

	/**
	 * Runs one task in a short-lived worker thread with its own SQLite
	 * connection. Both maintenance paths use it: the work is synchronous
	 * SQLite, which would otherwise block the event loop for its full duration.
	 * The worker is always terminated, including after a timeout, so a task
	 * stuck in uninterruptible I/O cannot outlive its deadline.
	 */
	private async runWorkerTask(task: MaintenanceTask, timeoutMs: number): Promise<MaintenanceReply> {
		const worker = this.createWorker();
		try {
			return await withTimeout(
				new Promise<MaintenanceReply>((resolve, reject) => {
					const post = worker.postMessage.bind(worker);
					worker.addEventListener("message", (event) => resolve(event.data));
					worker.addEventListener("error", (event) => reject(new Error(event.message || "SQLite maintenance worker failed")));
					post(task);
				}),
				timeoutMs,
				"SQLite maintenance worker",
			);
		} finally {
			worker.terminate();
		}
	}
}
