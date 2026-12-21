import { Database } from "bun:sqlite";
import { closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";

import { env } from "@/config/env.config";
import { GIB, KIB, MIB } from "@/utils/bytes/bytes.utils";
import { DomainError, fsErrorCode, isMissingFile } from "@/utils/errors/domain.errors";
import { restrictToOwnerSync } from "@/utils/filesystem/file.utils";
import { clamp } from "@/utils/math/math.utils";
import { getTotalMemoryKiB } from "@/utils/memory/mem.utils";
import { isRecord } from "@/utils/types/type.utils";

export interface SqliteConnectionOptions {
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

/**
 * Lock wait of the health probe. Bun's SQLite is synchronous, so a probe
 * busy-waiting on the event loop freezes every request and even its own
 * deadline cannot fire; the health endpoint needs a short, bounded wait
 * (the main connection keeps its 5 s for ordinary reads).
 */
const PROBE_BUSY_TIMEOUT_MS = 250;

/** The probe reads one catalog row; a small page cache keeps the third connection cheap. */
const PROBE_PAGE_CACHE_KIB = 2 * KIB;

Database.MAX_QUERY_CACHE_SIZE = QUERY_CACHE_ENTRIES;

function isReadOnlyOpenError(error: unknown): boolean {
	if (!isRecord(error)) return false;
	const code = error.code;

	return code === "EACCES" || code === "EPERM" || code === "EROFS";
}

function rejectSymlinkedDatabasePath(path: string): void {
	try {
		if (!lstatSync(path).isSymbolicLink()) return;
	} catch (error) {
		if (isMissingFile(error)) return;
		throw error;
	}

	throw new DomainError("validation", `Database path must not be a symbolic link: ${path}`, {
		code: "validation.invalid_request",
	});
}

/** `O_NOFOLLOW` closes the check-open race on POSIX; Windows has no equivalent open flag. */
function atomicNoFollowFlag(): number {
	return process.platform === "win32" ? 0 : constants.O_NOFOLLOW;
}

/**
 * The two SQLite connections behind the database factory: the main connection
 * and the dedicated transaction connection, created lazily. Owns opening the
 * database file and every per-connection pragma (page cache, mmap window,
 * temp store, worker threads) sized from host memory and database size.
 */
export class SqliteConnection {
	public readonly path: string;
	public readonly sqlite: Database;
	private readonly memoryOverrideKiB: number | undefined;
	private readonly databaseSizeOverrideBytes: number | undefined;
	private txSqlite: Database | null = null;
	private probeSqlite: Database | null = null;

	constructor(path: string, options: SqliteConnectionOptions = {}) {
		this.path = path;
		this.memoryOverrideKiB = options.totalMemoryKiB;
		this.databaseSizeOverrideBytes = options.databaseSizeBytes;
		// With secrets provided via env, nothing else creates ROOT_DIR before this
		// constructor runs at import time — a missing directory would surface as a
		// raw SQLITE_CANTOPEN crash instead of a boot-time recovery. Owner-only:
		// the folder holds the database and its WAL sidecars.
		// Tests import this module process-wide; they pre-create the file 0600 and must
		// keep the suite's own umask so unrelated mode assertions stay meaningful.
		if (process.platform !== "win32" && env.REELVAULT_TEST_MODE !== "true") process.umask(0o077);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		// Pre-create the database owner-only so the very first open cannot create a
		// world-readable file and the WAL/SHM sidecars inherit the same mode. A
		// symlinked database path is refused instead of chmod-following the link.
		rejectSymlinkedDatabasePath(path);
		let fd: number;
		try {
			fd = openSync(path, constants.O_CREAT | constants.O_WRONLY | constants.O_APPEND | atomicNoFollowFlag(), 0o600);
		} catch (error) {
			if (fsErrorCode(error) === "ELOOP") {
				throw new DomainError("validation", `Database path must not be a symbolic link: ${path}`, {
					cause: error,
					code: "validation.invalid_request",
				});
			}
			throw error;
		}
		try {
			if (process.platform !== "win32") {
				try {
					fchmodSync(fd, 0o600);
				} catch {
					// Filesystems without POSIX modes keep the file usable; the path-level hardening below is best effort too.
				}
			}
		} finally {
			closeSync(fd);
		}
		this.sqlite = new Database(path);
		this.configureConnection(this.sqlite);
		// The database holds password hashes, session tokens and backup credentials; the journal files follow its mode.
		for (const databasePath of [path, `${path}-wal`, `${path}-shm`]) restrictToOwnerSync(databasePath);
	}

	/**
	 * Dedicated connection for top-level transactions. SQLite allows a single
	 * writer: keeping transactions on their own connection prevents plain
	 * statements from unrelated tasks from interleaving into an open transaction
	 * (previously their writes were silently rolled back with it). WAL lets the
	 * main connection keep reading while a transaction holds the write lock.
	 * Created on first use.
	 */
	getTransactionConnection(): Database {
		if (!this.txSqlite) {
			this.txSqlite = new Database(this.path);
			this.configureConnection(this.txSqlite);
		}

		return this.txSqlite;
	}

	/** The transaction connection when it has been created, else `null`; never opens one. */
	existingTransactionConnection(): Database | null {
		return this.txSqlite;
	}

	/**
	 * Dedicated connection for the health probe, created on first use: query-only
	 * and with a short busy timeout. A probe sharing the main connection would
	 * busy-wait up to its 5 s on a locked database, freezing the whole event loop;
	 * this one gives up after `PROBE_BUSY_TIMEOUT_MS` and reports the database
	 * unavailable instead.
	 */
	getProbeConnection(): Database {
		if (!this.probeSqlite) {
			this.probeSqlite = new Database(this.path);
			this.probeSqlite.run("PRAGMA query_only = ON");
			this.probeSqlite.run(`PRAGMA busy_timeout = ${PROBE_BUSY_TIMEOUT_MS}`);
			this.probeSqlite.run(`PRAGMA cache_size = -${PROBE_PAGE_CACHE_KIB}`);
		}

		return this.probeSqlite;
	}

	/**
	 * One real read of the database file on the probe connection, then a write
	 * access check on the file itself: a database on a read-only file or mount
	 * answers reads but cannot be written, so health must report it read-only.
	 * Opening for append neither locks nor modifies the file, so it stays safe
	 * while a writer holds the write lock.
	 */
	probe(): "ok" | "read_only" {
		this.getProbeConnection().query("SELECT 1 FROM sqlite_schema LIMIT 1").get();
		try {
			closeSync(openSync(this.path, "r+"));
		} catch (error) {
			if (isReadOnlyOpenError(error)) return "read_only";
			throw error;
		}

		return "ok";
	}

	/**
	 * Closes every connection; each is attempted even when an earlier close
	 * fails, so a failed shutdown can be retried instead of abandoning one.
	 */
	closeAll(): void {
		try {
			this.sqlite.close();
		} finally {
			try {
				this.txSqlite?.close();
			} finally {
				this.probeSqlite?.close();
			}
		}
	}

	/** Reapply the database-size-aware mmap to both connections after the file grows or is replaced. */
	refreshMmapSize(): void {
		const mmapSize = this.resolveMmapSizeBytes();
		this.sqlite.run(`PRAGMA mmap_size = ${mmapSize}`);
		this.txSqlite?.run(`PRAGMA mmap_size = ${mmapSize}`);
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

	private readPragmaNumber(connection: Database, name: "page_count" | "page_size"): number {
		const row: unknown = connection.query(`PRAGMA ${name}`).get();
		const value = isRecord(row) ? Object.values(row)[0] : undefined;

		return typeof value === "number" ? value : 0;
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
