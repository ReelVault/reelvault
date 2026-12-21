import { basename, dirname, join, resolve } from "node:path";

import { DomainError, isMissingFile } from "@/utils/errors/domain.errors";
import { getFileStats, readFile, writeFileAtomic } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { isNonEmptyString, isRecord } from "@/utils/types/type.utils";

const logger = createLogger("PluginLockfileStore");

export const LOCKFILE_NAME = "plugins.lock.json";
const LOCKFILE_VERSION = 1;

export interface InstalledPluginRecord {
	directory: string;
	integrity: string;
	installedAt: string;
	source: string;
	version: string;
	/** Persisted across restarts — a disabled plugin stays unloaded until explicitly enabled. */
	disabled?: boolean;
	/** Admin choice: the CSP sources the manifest declares are refused. Persisted across restarts and upgrades. */
	cspDisabled?: boolean;
	/** Admin choice: the installed version is kept, so catalog updates are not offered. */
	pinned?: boolean;
	/** Set by an upgrade until the new version has loaded once; a failed load rolls back to it. */
	previous?: PluginPreviousInstall;
}

/** The package an upgrade replaced. It stays on disk until the new version has loaded, then it is removed. */
export interface PluginPreviousInstall {
	version: string;
	integrity: string;
	installedAt: string;
	source: string;
	disabled?: boolean;
	cspDisabled?: boolean;
	pinned?: boolean;
	/** Basename of the directory the previous package was moved to, inside the plugins root. */
	backupDirectory: string;
}

export interface PluginLockfile {
	version: number;
	plugins: Record<string, InstalledPluginRecord>;
}

/** Owns read/write access to `plugins.lock.json` and validates its directory entries. */
export class PluginLockfileStore {
	private readonly pluginsDirectory: string;
	/** The parsed lockfile, keyed by the file's (size, mtime) — the file was read on every lookup. */
	private cached: { signature: string; lockfile: PluginLockfile } | undefined;

	constructor(pluginsDirectory: string) {
		this.pluginsDirectory = pluginsDirectory;
	}

	async read(): Promise<PluginLockfile> {
		const lockfilePath = this.lockfilePath();
		const stats = await getFileStats(lockfilePath);
		// The timestamp keeps its sub-millisecond precision: a lockfile rewritten
		// in the same millisecond (an install right after another one) must not
		// read as unchanged.
		const signature = stats ? `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}` : "missing";
		// Callers mutate the lockfile they read before writing it back, so every read hands out a
		// copy: a write that never reaches disk must not leave the cache holding the caller's edits.
		if (this.cached?.signature === signature) return structuredClone(this.cached.lockfile);

		try {
			const parsed: unknown = JSON.parse(await readFile(lockfilePath, "utf8"));
			if (!isPluginLockfile(parsed)) throw new DomainError("validation", `Invalid ${LOCKFILE_NAME}`, { code: "plugin.lockfile_invalid" });

			this.cached = { signature, lockfile: parsed };

			return structuredClone(parsed);
		} catch (error) {
			if (isMissingFile(error)) {
				const empty: PluginLockfile = { version: LOCKFILE_VERSION, plugins: {} };
				this.cached = { signature, lockfile: empty };

				return structuredClone(empty);
			}

			throw error;
		}
	}

	async write(lockfile: PluginLockfile): Promise<void> {
		const content = `${JSON.stringify(lockfile, null, 2)}\n`;
		try {
			await writeFileAtomic(this.lockfilePath(), content, { durable: true });
		} catch (error) {
			// The rename inside the durable write is its commit point: syncing the containing
			// directory afterwards can still throw (EIO, EMFILE) although the new content has
			// already landed. Verify what is on disk instead of assuming "threw" means "did
			// not land" — the installer's compensations restore packages against the lockfile,
			// so treating a landed write as failed would undo them against the stored record.
			const landed = await readFile(this.lockfilePath(), "utf8").catch(() => null);
			if (landed !== content) throw error;

			logger.warn("Lockfile reached disk but its directory could not be synced; treating the write as landed", { error });
		} finally {
			// The next read takes the file from disk again — also when this write failed before
			// landing, so the cache can never describe a write the disk does not have.
			this.cached = undefined;
		}
	}

	async writeRecord(pluginId: string, record: InstalledPluginRecord, options: { replace: boolean }): Promise<void> {
		const lockfile = await this.read();
		if (lockfile.plugins[pluginId] && !options.replace) {
			throw new DomainError("validation", `Plugin ${pluginId} already exists in ${LOCKFILE_NAME}`, {
				code: "plugin.already_installed",
				params: { plugin: pluginId },
			});
		}

		lockfile.plugins[pluginId] = record;
		await this.write(lockfile);
	}

	resolveInstalledDirectory(pluginId: string, record: InstalledPluginRecord): string {
		// The directory name may differ from the plugin id (manually dropped
		// packages), so validate it as a plain basename and keep the resolved
		// path inside the plugins root.
		if (basename(pluginId) !== pluginId || basename(record.directory) !== record.directory) {
			throw new DomainError("validation", `Plugin ${pluginId} has an unsafe ${LOCKFILE_NAME} directory entry`, {
				code: "plugin.lockfile_entry_unsafe",
				params: { plugin: pluginId },
			});
		}

		const pluginsDirectory = resolve(this.pluginsDirectory);
		const directory = resolve(pluginsDirectory, record.directory);
		if (dirname(directory) !== pluginsDirectory)
			throw new DomainError("validation", `Plugin ${pluginId} escapes the plugins directory`, {
				code: "plugin.directory_escape",
				params: { plugin: pluginId },
			});

		return directory;
	}

	/**
	 * The rollback point of an upgrade, resolved inside the plugins root. The
	 * backup directory is recorded as a plain basename, like an installed
	 * directory; anything else in a lockfile record is refused instead of being
	 * joined into a rename or removal outside the plugins directory.
	 */
	resolveBackupDirectory(pluginId: string, backupDirectory: string): string {
		if (!isSafeDirectoryBasename(backupDirectory)) {
			throw new DomainError("validation", `Plugin ${pluginId} has an unsafe ${LOCKFILE_NAME} backup directory entry`, {
				code: "plugin.lockfile_entry_unsafe",
				params: { plugin: pluginId },
			});
		}

		const pluginsDirectory = resolve(this.pluginsDirectory);
		const directory = resolve(pluginsDirectory, backupDirectory);
		if (dirname(directory) !== pluginsDirectory)
			throw new DomainError("validation", `Plugin ${pluginId} backup directory escapes the plugins directory`, {
				code: "plugin.directory_escape",
				params: { plugin: pluginId },
			});

		return directory;
	}

	private lockfilePath(): string {
		return join(resolve(this.pluginsDirectory), LOCKFILE_NAME);
	}
}

/** A plain directory name inside the plugins root: not a path, not `.` or `..` (which resolve to the root or its parent). */
function isSafeDirectoryBasename(value: string): boolean {
	return value.length > 0 && value !== "." && value !== ".." && basename(value) === value;
}

function isPluginLockfile(value: unknown): value is PluginLockfile {
	if (!isRecord(value) || value.version !== LOCKFILE_VERSION || !isRecord(value.plugins)) return false;

	return Object.values(value.plugins).every(
		(record) =>
			isRecord(record) &&
			isNonEmptyString(record.directory) &&
			isInstallFields(record) &&
			(record.previous === undefined || isPreviousInstall(record.previous)),
	);
}

/** Identity and admin-choice fields shared by an installed record and an upgrade's rollback point. */
function isInstallFields(value: Record<string, unknown>): boolean {
	return (
		isNonEmptyString(value.version) &&
		isNonEmptyString(value.integrity) &&
		isNonEmptyString(value.installedAt) &&
		isNonEmptyString(value.source) &&
		(value.disabled === undefined || typeof value.disabled === "boolean") &&
		(value.cspDisabled === undefined || typeof value.cspDisabled === "boolean") &&
		(value.pinned === undefined || typeof value.pinned === "boolean")
	);
}

function isPreviousInstall(value: unknown): value is PluginPreviousInstall {
	return (
		isRecord(value) && isNonEmptyString(value.backupDirectory) && isSafeDirectoryBasename(value.backupDirectory) && isInstallFields(value)
	);
}
