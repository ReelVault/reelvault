import { Database } from "bun:sqlite";

import { isRecord } from "@/utils/types/type.utils";

/** The read-side pragmas a connection resolved; a second connection mirrors them onto its own handle. */
export interface ReadConnectionPragmas {
	cacheSizeKiB: number;
	mmapSizeBytes: number;
	tempStore: "MEMORY" | "FILE";
	threads: number;
}

/** One pragma value from a connection, or undefined when SQLite does not report it. */
function readPragma(connection: Database, statement: string): unknown {
	const row = connection.query(statement).get();

	return isRecord(row) ? Object.values(row)[0] : undefined;
}

/**
 * The read pragmas of a live connection (page cache, mmap window, temp store,
 * sorter threads). A second read connection that does not mirror them runs
 * 2-3x slower on the same SQL: the defaults are a 2 MiB page cache, no mmap and
 * disk-backed temp B-trees.
 */
export function readConnectionPragmas(connection: Database): ReadConnectionPragmas {
	const cacheSize = readPragma(connection, "PRAGMA cache_size");
	const mmapSize = readPragma(connection, "PRAGMA mmap_size");
	const tempStore = readPragma(connection, "PRAGMA temp_store");
	const threads = readPragma(connection, "PRAGMA threads");
	if (typeof cacheSize !== "number" || typeof mmapSize !== "number" || typeof tempStore !== "number" || typeof threads !== "number") {
		throw new Error("The server connection did not report its read pragmas");
	}

	return {
		cacheSizeKiB: Math.abs(cacheSize),
		mmapSizeBytes: mmapSize,
		tempStore: tempStore === 2 ? "MEMORY" : "FILE",
		threads,
	};
}

/**
 * Opens a read-only connection that mirrors `pragmas` of the server's own
 * connection. Read-only keeps the server's write lock and connection untouched;
 * a WAL database stays readable because the server keeps its shared-memory
 * index open.
 */
export function openReadOnlyConnection(path: string, pragmas: ReadConnectionPragmas): Database {
	const connection = new Database(path, { readonly: true });
	try {
		connection.run("PRAGMA busy_timeout = 5000");
		connection.run(`PRAGMA cache_size = -${pragmas.cacheSizeKiB}`);
		connection.run(`PRAGMA mmap_size = ${pragmas.mmapSizeBytes}`);
		connection.run(`PRAGMA temp_store = ${pragmas.tempStore}`);
		connection.run(`PRAGMA threads = ${pragmas.threads}`);
	} catch (error) {
		connection.close();
		throw error;
	}

	return connection;
}
