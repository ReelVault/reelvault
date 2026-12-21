import { readdir, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";

import { INSTANCE_LOCK_FILE_NAME } from "@/utils/process/instance-lock.utils";

/**
 * Entries the boot itself creates before the database opens: the log folder,
 * the secrets file and the instance lock. Everything else in the data directory
 * was left by an earlier run or by the operator, so it is evidence that an
 * installation lived here.
 */
const BOOT_OWNED_ENTRIES: ReadonlySet<string> = new Set(["logs", "secrets.env", INSTANCE_LOCK_FILE_NAME]);

/** A SQLite database file is never empty: a zero-byte file is one an interrupted open created. */
async function isMissingOrEmpty(path: string): Promise<boolean> {
	try {
		return (await stat(path)).size === 0;
	} catch {
		return true;
	}
}

/**
 * What in the database's directory proves an installation existed there while
 * the database file is missing or empty: every entry the boot does not create
 * itself (data folders such as backups/ or images/, plugins, an old database
 * under another name, stray files) plus the WAL/SHM/journal sidecars of a
 * vanished database. Returns an empty list for a genuinely fresh data directory.
 *
 * A detached disk or a wrong mount that leaves the whole directory empty is
 * indistinguishable from a first boot: nothing inside ROOT_DIR survives when
 * ROOT_DIR itself is the empty mount point. Closing that case needs an
 * installation sentinel written outside ROOT_DIR (installer/deployment state),
 * which is a product decision, not a guess this guard can make.
 */
export async function existingInstallationEvidence(dbPath: string): Promise<string[]> {
	if (!(await isMissingOrEmpty(dbPath))) return [];

	const root = dirname(dbPath);
	const databaseName = basename(dbPath);
	let entries: string[];
	try {
		entries = await readdir(root);
	} catch {
		return [];
	}

	return entries.filter((name) => name !== databaseName && !BOOT_OWNED_ENTRIES.has(name));
}
