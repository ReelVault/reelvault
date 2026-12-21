import { Database } from "bun:sqlite";

import { isRecord } from "@/utils/types/type.utils";

/**
 * One unit of out-of-request database work. The manager builds it from typed
 * fields instead of a script string: nothing is evaluated as code in here.
 */
export type MaintenanceTask =
	| { kind: "vacuumInto"; dbPath: string; targetPath: string; busyTimeoutMs: number }
	| { kind: "quickCheck"; dbPath: string; busyTimeoutMs: number }
	| { kind: "verifyBackup"; dbPath: string; busyTimeoutMs: number; migrationsTable: string | null };

/** `migrationsJournal` is null when the task did not ask for it. */
export type MaintenanceReply = { ok: true; messages: unknown[]; migrationsJournal: boolean | null } | { ok: false; error: string };

/** `postMessage` with `Reflect.apply` keeps the one-argument worker signature. */
function reply(message: MaintenanceReply): void {
	Reflect.apply(globalThis.postMessage, globalThis, [message]);
}

/** SQLite's quick check rows, exactly as `PRAGMA quick_check` reports them. */
function quickCheckMessages(db: Database): unknown[] {
	const rows: unknown = db.query("PRAGMA quick_check").all();
	if (!Array.isArray(rows)) return [];

	return rows.map((row) => (isRecord(row) ? row.quick_check : undefined));
}

/**
 * Runs the same synchronous SQLite statements that used to be a `bun -e`
 * child script, on this worker thread: `VACUUM INTO`, `PRAGMA quick_check`
 * and the migration-journal probe. The server's event loop stays free for the
 * whole rewrite or scan, which is the only reason this work leaves the main
 * thread. The worker is short-lived: the manager terminates it after each task.
 */
globalThis.addEventListener("message", (event: MessageEvent<MaintenanceTask>) => {
	const task = event.data;
	let db: Database | undefined;
	try {
		// The backup rewrites into another file and the verification only reads,
		// so both keep the read-only connection the child script had; the live
		// quick check keeps the read-write default.
		db = task.kind === "quickCheck" ? new Database(task.dbPath) : new Database(task.dbPath, { readonly: true });
		db.run(`PRAGMA busy_timeout = ${task.busyTimeoutMs}`);
		if (task.kind === "vacuumInto") {
			db.run("VACUUM INTO ?", [task.targetPath]);
			reply({ ok: true, messages: [], migrationsJournal: null });

			return;
		}

		const messages = quickCheckMessages(db);
		if (task.kind === "quickCheck") {
			reply({ ok: true, messages, migrationsJournal: null });

			return;
		}

		let journal: boolean | null = null;
		if (task.migrationsTable !== null) {
			journal = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(task.migrationsTable) !== null;
		}
		reply({ ok: true, messages, migrationsJournal: journal });
	} catch (error) {
		reply({ ok: false, error: error instanceof Error ? error.message : String(error) });
	} finally {
		db?.close();
	}
});
