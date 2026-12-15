import { cp, mkdir, rename } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { PluginInstallDirection } from "@reelvault/sdk/common";
import { resolvePluginDirectoryName } from "@/plugins/lifecycle/host/plugin-directory.resolver";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { DomainError, isMissingFile } from "@/utils/errors/domain.errors";
import { type DirectoryEntry, directoryExists, readDirectoryEntries, removeTree } from "@/utils/filesystem/directory.utils";
import { statWithTimeout } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { isNewerVersion } from "@/utils/release/semver.utils";
import { readPluginManifests } from "./host/plugin-directory.reader";
import { activateStagedPackage } from "./installer/activate.service";
import {
	assertPackageDirectory,
	assertSeparateDirectories,
	loadInstallableManifest,
	verificationConcurrency,
} from "./installer/checks.guard";
import {
	backupMutableConfig,
	discardConfigBackup,
	preserveMutableConfig,
	restoreUninstalledConfig,
} from "./installer/config-backup.service";
import { calculateDirectoryIntegrity, calculateDirectoryIntegrityWithSymlinkCheck } from "./installer/directory-hash.utils";
import { type InstalledPluginRecord, LOCKFILE_NAME, type PluginLockfile, PluginLockfileStore } from "./installer/lockfile.store";
import { buildInstallRecord, restoredRecord } from "./installer/records.mapper";
import { assertNoSymbolicLinks } from "./installer/symlink.guard";
import { loadPluginManifest } from "./plugin.manifest";

const logger = createLogger("PluginInstaller");

/** Staging copies live beside the installed packages, named by these prefixes; plugin discovery ignores them. */
const INSTALL_STAGING_PREFIX = ".install-";
const UPGRADE_STAGING_PREFIX = ".upgrade-";
const FAILED_STAGING_PREFIX = ".failed-";
const UNINSTALL_STAGING_PREFIX = ".uninstall-";
/** The `<pluginId>-<uuid>` tail every staging name this installer produces ends with. */
const STAGING_UUID_SUFFIX = /-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * An install finishes in seconds-to-minutes and installs in this process are serialized, so a staging
 * directory far older than a day belongs to a dead process, not a live one.
 */
const ABANDONED_STAGING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export type { InstalledPluginRecord } from "./installer/lockfile.store";

/** Direction of an install relative to the version it replaces. An unordered pair is a plain replacement. */
export function installDirection(previousVersion: string | undefined, version: string): PluginInstallDirection {
	if (previousVersion === undefined) return "install";
	if (previousVersion === version) return "reinstall";

	return isNewerVersion(previousVersion, version) ? "downgrade" : "upgrade";
}

export interface InstalledPlugin {
	id: string;
	record: InstalledPluginRecord;
}

export interface InstallOptions {
	/**
	 * Replace an already-installed plugin of the same id. Without this flag a
	 * colliding target directory is a hard error — upgrades must be explicit.
	 */
	upgrade?: boolean;
	/** Recorded in the lockfile for provenance (defaults to the source directory). */
	source?: string;
}

interface InstallResult {
	id: string;
	directory: string;
	record: InstalledPluginRecord;
}

/** A package copied into staging and checked, waiting to be swapped in. */
interface StagedInstall {
	pluginsDirectory: string;
	stagingDirectory: string;
	targetName: string;
	targetDirectory: string;
	manifest: { id: string; version: string };
	recordedSource: string;
	isUpgrade: boolean;
}

/** An admin choice stored on a lockfile record. */
type AdminFlag = "disabled" | "cspDisabled" | "pinned";

export class PluginInstaller {
	private readonly pluginsDirectory: string;
	private readonly lockfileStore: PluginLockfileStore;

	constructor(pluginsDirectory: string, lockfileStore: PluginLockfileStore = new PluginLockfileStore(pluginsDirectory)) {
		this.pluginsDirectory = pluginsDirectory;
		this.lockfileStore = lockfileStore;
	}

	async install(sourceDirectory: string, options: InstallOptions = {}): Promise<InstallResult> {
		const source = resolve(sourceDirectory);
		const pluginsDirectory = resolve(this.pluginsDirectory);
		assertSeparateDirectories(source, pluginsDirectory);
		// awaits: sequential — the package is validated before its manifest is read
		await assertPackageDirectory(source);

		const manifest = await loadInstallableManifest(source);
		const targetName = await this.resolveInstalledDirectoryName(manifest.id);
		const targetDirectory = join(pluginsDirectory, targetName);
		const targetExists = await directoryExists(targetDirectory);
		if (targetExists && !options.upgrade) {
			throw new DomainError("validation", `Plugin ${manifest.id} is already installed in ${targetDirectory}`, {
				code: "plugin.already_installed",
				params: { pluginId: manifest.id },
			});
		}

		const isUpgrade = targetExists && options.upgrade === true;

		await mkdir(this.pluginsDirectory, { recursive: true });
		const stagingDirectory = join(pluginsDirectory, `${INSTALL_STAGING_PREFIX}${manifest.id}-${crypto.randomUUID()}`);
		try {
			await stagePackage(source, stagingDirectory, manifest);

			// An upgrade replaces the whole package directory, but admin-entered
			// settings (API keys, toggles) live in `config.json` inside that
			// directory and must survive. Carry the previous file into the staged
			// build before the old directory is renamed aside. A fresh install of a
			// plugin that was uninstalled gets its configuration back from the backup
			// taken then.
			if (isUpgrade) await preserveMutableConfig(targetDirectory, stagingDirectory);
			else await restoreUninstalledConfig(pluginsDirectory, manifest.id, stagingDirectory);

			return await this.commitStagedInstall({
				pluginsDirectory,
				stagingDirectory,
				targetName,
				targetDirectory,
				manifest,
				recordedSource: options.source ?? source,
				isUpgrade,
			});
		} catch (error) {
			const cleanupFailures: unknown[] = [];
			try {
				await removeTree(stagingDirectory);
			} catch (cleanupError) {
				cleanupFailures.push(cleanupError);
			}
			if (cleanupFailures.length > 0) {
				throw new AggregateError(cleanupFailures, "Installing the plugin failed and removing its staged copy also failed", {
					cause: error,
				});
			}

			throw error;
		}
	}

	/**
	 * Swaps the staged package into place and records it. A failed record write
	 * puts the package it replaced back, and the replaced package stays as the
	 * rollback point of an upgrade.
	 */
	private async commitStagedInstall(staged: StagedInstall): Promise<InstallResult> {
		const { pluginsDirectory, stagingDirectory, targetName, targetDirectory, manifest, recordedSource, isUpgrade } = staged;
		// The lockfile record decides whether the entry may be replaced — a record
		// whose directory is missing must still be replaceable, or reinstall is
		// refused with `plugin.already_installed` forever.
		const existingRecord = (await this.lockfileStore.read()).plugins[manifest.id];
		const previousRecord = isUpgrade ? existingRecord : undefined;
		// An upgrade keeps the package it replaces as a rollback point (`previous`). Without a lockfile record there is nothing to roll back to.
		let backupDirectory: string | undefined;
		if (isUpgrade) {
			backupDirectory = join(pluginsDirectory, `${UPGRADE_STAGING_PREFIX}${manifest.id}-${crypto.randomUUID()}`);
		}

		const record = buildInstallRecord({
			targetDirectory,
			version: manifest.version,
			integrity: await calculateDirectoryIntegrity(stagingDirectory),
			source: recordedSource,
			previousRecord,
			backupDirectory,
		});

		await activateStagedPackage({ stagingDirectory, targetDirectory, backupDirectory });

		try {
			await this.lockfileStore.writeRecord(manifest.id, record, { replace: existingRecord !== undefined });
		} catch (error) {
			// Both restore steps are attempted independently: a failed removal of the new
			// package must not skip putting the replaced one back, and neither failure may
			// mask the record write that sent the install here.
			const restoreFailures: unknown[] = [];
			try {
				await removeTree(targetDirectory);
			} catch (restoreError) {
				restoreFailures.push(restoreError);
			}
			if (backupDirectory) {
				try {
					await rename(backupDirectory, targetDirectory);
				} catch (restoreError) {
					restoreFailures.push(restoreError);
				}
			}
			if (restoreFailures.length > 0) {
				throw new AggregateError(restoreFailures, "Recording the installed plugin failed and restoring the previous package also failed", {
					cause: error,
				});
			}

			throw error;
		}

		// Only the package this upgrade replaced is dropped: a second upgrade before the first is confirmed.
		if (backupDirectory && !record.previous) {
			await this.removeAfterCommit("Could not remove the replaced package after an upgrade", () => removeTree(backupDirectory));
		}
		if (previousRecord?.previous) {
			const superseded = previousRecord.previous;
			await this.removeAfterCommit("Could not remove the superseded rollback point", () => this.removeRollbackPoint(superseded));
		}
		if (!isUpgrade) {
			await this.removeAfterCommit("Could not discard the config backup", () => discardConfigBackup(pluginsDirectory, manifest.id));
		}

		await this.removeDuplicateDirectories(manifest.id, targetName);

		return { id: manifest.id, directory: targetDirectory, record };
	}

	/**
	 * Directory an id already lives in: the lockfile record wins, then a manifest
	 * scan. Falls back to the manifest id for a fresh install. Upgrading into the
	 * existing directory avoids a second directory for the same id, which would
	 * otherwise race at boot and make reloads pick an arbitrary build.
	 */
	private async resolveInstalledDirectoryName(pluginId: string): Promise<string> {
		const lockfile = await this.lockfileStore.read();
		const resolved = await resolvePluginDirectoryName(pluginId, lockfile, this.pluginsDirectory);

		return resolved ?? pluginId;
	}

	/** Deletes the package an upgrade replaced, once its lockfile record no longer points at it. */
	private async removeRollbackPoint(previous: { backupDirectory: string }): Promise<void> {
		await removeTree(join(this.pluginsDirectory, previous.backupDirectory));
	}

	/**
	 * Best-effort removal after the lockfile has committed. The operation already succeeded
	 * on disk, so a cleanup failure is logged and left for the startup reconciliation sweep
	 * instead of reporting the committed operation as failed (and, at the manager layer,
	 * rolling back a plugin that is in fact installed and loaded).
	 */
	private async removeAfterCommit(description: string, remove: () => Promise<void>): Promise<void> {
		try {
			await remove();
		} catch (error) {
			logger.warn(description, { error });
		}
	}

	/** Best-effort removal of other directories carrying the same plugin id. */
	private async removeDuplicateDirectories(pluginId: string, targetName: string): Promise<void> {
		for await (const { directoryName, manifest } of readPluginManifests(this.pluginsDirectory)) {
			if (directoryName === targetName || manifest.id !== pluginId) continue;

			try {
				await removeTree(join(this.pluginsDirectory, directoryName));
				logger.warn("Removed a duplicate plugin directory for the same plugin id", { pluginId, directory: directoryName });
			} catch (error) {
				logger.warn("Could not remove a duplicate plugin directory", { pluginId, directory: directoryName, error });
			}
		}
	}

	/**
	 * Drops the rollback point of an upgrade once the new version has loaded.
	 * Returns whether there was one to drop.
	 */
	async confirmUpgrade(pluginId: string): Promise<boolean> {
		const lockfile = await this.lockfileStore.read();
		const record = lockfile.plugins[pluginId];
		if (!record?.previous) return false;

		const confirmed: InstalledPluginRecord = { ...record };
		Reflect.deleteProperty(confirmed, "previous");
		lockfile.plugins[pluginId] = confirmed;
		await this.lockfileStore.write(lockfile);
		// The confirm has landed in the lockfile; removing the backup is cleanup the startup
		// reconciliation finishes, so its failure must not report the loaded upgrade as failed.
		const previous = record.previous;
		await this.removeAfterCommit("Could not remove the confirmed rollback point", () => this.removeRollbackPoint(previous));

		return true;
	}

	/**
	 * Puts the package an unconfirmed upgrade replaced back in place and restores
	 * its lockfile record. The configuration saved since the upgrade is carried
	 * over. Returns the restored record, or undefined when there is no rollback point.
	 */
	async rollbackUpgrade(pluginId: string): Promise<InstalledPluginRecord | undefined> {
		const lockfile = await this.lockfileStore.read();
		const record = lockfile.plugins[pluginId];
		if (!record?.previous) return undefined;

		const current = this.lockfileStore.resolveInstalledDirectory(pluginId, record);
		const backup = join(this.pluginsDirectory, record.previous.backupDirectory);
		const failed = join(this.pluginsDirectory, `.failed-${pluginId}-${crypto.randomUUID()}`);

		const restored = restoredRecord(record.previous, record.directory);

		// Same-directory renames, so the failed build is moved aside before the previous package takes its place.
		await rename(current, failed);
		let swapped = false;
		try {
			await rename(backup, current);
			swapped = true;
			await preserveMutableConfig(failed, current);
			lockfile.plugins[pluginId] = restored;
			// The record is written while the failed build still sits beside the restored package,
			// so a failure up to here puts both packages back; the failed copy is dropped only after.
			await this.lockfileStore.write(lockfile);
		} catch (error) {
			// Both packages go back independently: a failed first rename must not skip the second
			// one or mask the error that sent the rollback here.
			const restoreFailures: unknown[] = [];
			if (swapped) {
				try {
					await rename(current, backup);
				} catch (restoreError) {
					restoreFailures.push(restoreError);
				}
			}
			try {
				await rename(failed, current);
			} catch (restoreError) {
				restoreFailures.push(restoreError);
			}
			if (restoreFailures.length > 0) {
				throw new AggregateError(restoreFailures, "Plugin rollback failed and restoring the previous package also failed", {
					cause: error,
				});
			}

			throw error;
		}
		// The rollback has landed; removing the set-aside failed build is cleanup the startup
		// reconciliation finishes, so its failure must not report a successful rollback as failed.
		try {
			await removeTree(failed);
		} catch (cleanupError) {
			logger.warn("Could not remove the failed plugin copy left by a rollback", { pluginId, directory: failed, error: cleanupError });
		}

		return restored;
	}

	async list(): Promise<InstalledPlugin[]> {
		const lockfile = await this.lockfileStore.read();

		return Object.entries(lockfile.plugins)
			.map(([id, record]) => ({ id, record }))
			.toSorted((left, right) => left.id.localeCompare(right.id));
	}

	async verify(): Promise<InstalledPlugin[]> {
		const hashed = await this.hashInstalledPlugins();
		for (const { plugin, integrity } of hashed) {
			if (integrity !== plugin.record.integrity) {
				throw new DomainError("validation", `Plugin ${plugin.id} integrity does not match ${LOCKFILE_NAME}`, {
					code: "plugin.integrity_mismatch",
					params: { plugin: plugin.id },
				});
			}
		}

		return hashed.map(({ plugin }) => plugin);
	}

	/**
	 * Advisory reconciliation: re-hashes every installed package and rewrites the
	 * lockfile record when it no longer matches. A package refreshed out-of-band
	 * stops reporting a false mismatch on every subsequent boot. Returns the ids
	 * whose records changed.
	 */
	async refreshIntegrity(): Promise<string[]> {
		const hashed = await this.hashInstalledPlugins();
		if (hashed.length === 0) return [];

		const lockfile = await this.lockfileStore.read();
		const refreshed: string[] = [];
		for (const { plugin, integrity } of hashed) {
			if (integrity === plugin.record.integrity) continue;

			lockfile.plugins[plugin.id] = { ...plugin.record, integrity };
			refreshed.push(plugin.id);
		}

		if (refreshed.length > 0) await this.lockfileStore.write(lockfile);

		return refreshed.toSorted((left, right) => left.localeCompare(right));
	}

	/**
	 * Reconciles the staging directories a dead process left in the plugins root against the
	 * lockfile. Interrupted rollbacks (`.failed-*`) and uninstalls (`.uninstall-*`) are finished
	 * or undone first — the lockfile still describes the state before them, so their packages are
	 * put back or their restored record is written. What remains is swept: interrupted install
	 * copies (`.install-*`, which no record ever points at), rollback points (`.upgrade-*`) the
	 * lockfile no longer references, and staging copies of operations whose record was already
	 * written. A rollback point a record still references is the active version's way back and is
	 * never removed, a staging copy a recovery still needs is never swept, and a fresh staging
	 * directory (a live install in another process) is left alone by the age gate. An unreadable
	 * lockfile aborts the reconciliation: without it, nothing can be told apart.
	 */
	async reconcileAbandonedStaging(): Promise<void> {
		let entries: DirectoryEntry[];
		try {
			entries = await readDirectoryEntries(this.pluginsDirectory);
		} catch (error) {
			if (isMissingFile(error)) return;

			throw error;
		}

		// The lockfile decides which rollback points are still referenced; an unreadable one aborts above.
		const lockfile = await this.lockfileStore.read();

		// Startup runs before the listener and a second instance refuses to start, so no live
		// operation owns these names: recovery needs no age gate.
		// awaits: sequential — rollbacks are recovered before uninstalls so both read one lockfile state
		await this.recoverInterruptedRollbacks(lockfile, entries);
		await this.recoverInterruptedUninstalls(lockfile, entries);

		// Recovery may have failed to write a restored record, leaving the local lockfile ahead of
		// the disk; the sweep decides from what the disk actually records.
		const lockfileAfterRecovery = await this.lockfileStore.read();

		const referencedBackups = new Set<string>();
		for (const record of Object.values(lockfileAfterRecovery.plugins)) {
			if (record.previous) referencedBackups.add(basename(record.previous.backupDirectory));
		}

		const abandoned = entries.filter(
			(entry) =>
				entry.isDirectory &&
				(entry.name.startsWith(INSTALL_STAGING_PREFIX) ||
					entry.name.startsWith(UPGRADE_STAGING_PREFIX) ||
					entry.name.startsWith(FAILED_STAGING_PREFIX) ||
					entry.name.startsWith(UNINSTALL_STAGING_PREFIX)) &&
				!referencedBackups.has(entry.name),
		);
		if (abandoned.length === 0) return;

		await mapConcurrent(abandoned, verificationConcurrency(), async (entry) => {
			const path = join(this.pluginsDirectory, entry.name);
			try {
				if (!(await this.isSweepableStagingEntry(entry, lockfileAfterRecovery))) return;

				const stats = await statWithTimeout(path);
				if (Date.now() - stats.mtimeMs <= ABANDONED_STAGING_MAX_AGE_MS) return;

				await removeTree(path);
				logger.warn("Removed abandoned plugin staging directory", { directory: entry.name });
			} catch (error) {
				if (isMissingFile(error)) return;

				logger.warn("Failed to remove abandoned plugin staging directory", { directory: entry.name, error });
			}
		});
	}

	/**
	 * Finishes or undoes rollbacks a dead process stopped mid-swap. The failed build aside with
	 * no package in place means the swap never landed, so it goes back and the rollback can be
	 * retried; the package in place with its rollback point gone means the swap landed but the
	 * restored record was never written, so the rollback is completed here.
	 */
	private async recoverInterruptedRollbacks(lockfile: PluginLockfile, entries: DirectoryEntry[]): Promise<void> {
		for (const [pluginId, record] of Object.entries(lockfile.plugins)) {
			if (!record.previous) continue;

			const failedEntries = entries.filter((entry) => entry.isDirectory && stagingPluginId(entry.name, FAILED_STAGING_PREFIX) === pluginId);
			if (failedEntries.length === 0) continue;

			const current = this.lockfileStore.resolveInstalledDirectory(pluginId, record);
			const backup = join(this.pluginsDirectory, record.previous.backupDirectory);
			try {
				if (!(await directoryExists(current))) {
					const failed = await newestStagingEntry(this.pluginsDirectory, failedEntries);
					await rename(join(this.pluginsDirectory, failed.name), current);
					logger.warn("Restored a plugin package left aside by an interrupted rollback", { pluginId, directory: failed.name });
				} else if (!(await directoryExists(backup))) {
					const failed = await newestStagingEntry(this.pluginsDirectory, failedEntries);
					const failedDirectory = join(this.pluginsDirectory, failed.name);
					await preserveMutableConfig(failedDirectory, current);
					lockfile.plugins[pluginId] = restoredRecord(record.previous, record.directory);
					// awaits: sequential — the restored record is written before the failed copy is removed
					await this.lockfileStore.write(lockfile);
					await removeTree(failedDirectory);
					logger.warn("Completed a plugin rollback interrupted before its record was written", { pluginId, directory: failed.name });
				}
			} catch (error) {
				logger.warn("Failed to recover a plugin package left by an interrupted rollback", { pluginId, error });
			}
		}
	}

	/**
	 * Puts back a package a dead process moved aside for an uninstall whose lockfile write never
	 * landed. When several set-aside copies of one plugin survived, the newest wins — like the
	 * rollback recovery above — instead of whichever copy the directory listing returns first.
	 */
	private async recoverInterruptedUninstalls(lockfile: PluginLockfile, entries: DirectoryEntry[]): Promise<void> {
		for (const [pluginId, record] of Object.entries(lockfile.plugins)) {
			const candidates = entries.filter((entry) => entry.isDirectory && stagingPluginId(entry.name, UNINSTALL_STAGING_PREFIX) === pluginId);
			if (candidates.length === 0) continue;

			try {
				const current = this.lockfileStore.resolveInstalledDirectory(pluginId, record);
				if (await directoryExists(current)) continue;

				const entry = await newestStagingEntry(this.pluginsDirectory, candidates);
				await rename(join(this.pluginsDirectory, entry.name), current);
				logger.warn("Restored a plugin package left aside by an interrupted uninstall", { pluginId, directory: entry.name });
			} catch (error) {
				logger.warn("Failed to recover a plugin package left by an interrupted uninstall", { pluginId, error });
			}
		}
	}

	/**
	 * Whether the sweep may take this staging copy. Install copies and unreferenced rollback
	 * points always may; a failed or uninstall copy only once no recovery still needs it — the
	 * package it belongs to is back in place (or its record is gone, so the copy is a leftover).
	 * A name this installer did not produce (no uuid tail) is never swept.
	 */
	private async isSweepableStagingEntry(entry: DirectoryEntry, lockfile: PluginLockfile): Promise<boolean> {
		if (entry.name.startsWith(INSTALL_STAGING_PREFIX) || entry.name.startsWith(UPGRADE_STAGING_PREFIX)) return true;

		if (entry.name.startsWith(FAILED_STAGING_PREFIX)) {
			const pluginId = stagingPluginId(entry.name, FAILED_STAGING_PREFIX);
			if (pluginId === undefined) return false;

			const record = lockfile.plugins[pluginId];
			if (!record?.previous) return true;

			const current = this.lockfileStore.resolveInstalledDirectory(pluginId, record);
			const backup = join(this.pluginsDirectory, record.previous.backupDirectory);

			return (await directoryExists(current)) && (await directoryExists(backup));
		}

		if (entry.name.startsWith(UNINSTALL_STAGING_PREFIX)) {
			const pluginId = stagingPluginId(entry.name, UNINSTALL_STAGING_PREFIX);
			if (pluginId === undefined) return false;

			const record = lockfile.plugins[pluginId];
			if (!record) return true;

			const current = this.lockfileStore.resolveInstalledDirectory(pluginId, record);

			return await directoryExists(current);
		}

		return true;
	}

	/** Re-hashes every installed package and returns each plugin with its current on-disk integrity. */
	private async hashInstalledPlugins(): Promise<Array<{ plugin: InstalledPlugin; integrity: string }>> {
		const plugins = await this.list();

		return await mapConcurrent(plugins, verificationConcurrency(), async (plugin) => {
			const directory = this.lockfileStore.resolveInstalledDirectory(plugin.id, plugin.record);

			return { plugin, integrity: await calculateDirectoryIntegrityWithSymlinkCheck(directory) };
		});
	}

	/** Admin choice: keep the installed version, so the catalog offers no update for it. */
	async setPinned(pluginId: string, pinned: boolean): Promise<void> {
		await this.setAdminFlag(pluginId, "pinned", pinned);
	}

	/** Admin choice: whether the plugin's manifest may extend the content security policy. */
	async setCspDisabled(pluginId: string, disabled: boolean): Promise<void> {
		await this.setAdminFlag(pluginId, "cspDisabled", disabled);
	}

	async setDisabled(pluginId: string, disabled: boolean): Promise<void> {
		await this.setAdminFlag(pluginId, "disabled", disabled);
	}

	async getDisabledIds(): Promise<Set<string>> {
		const lockfile = await this.lockfileStore.read();

		return new Set(
			Object.entries(lockfile.plugins)
				.filter(([, record]) => record.disabled === true)
				.map(([id]) => id),
		);
	}

	async uninstall(pluginId: string): Promise<InstalledPluginRecord> {
		const lockfile = await this.lockfileStore.read();
		const record = requireRecord(lockfile, pluginId);

		const directory = this.lockfileStore.resolveInstalledDirectory(pluginId, record);
		const staging = join(this.pluginsDirectory, `${UNINSTALL_STAGING_PREFIX}${pluginId}-${crypto.randomUUID()}`);
		// The package is moved aside before its record is dropped: a stop in between leaves only
		// the dot-directory staging copy, which startup reconciles — never a record-less package
		// startup would load as if it had been dropped in by hand. A missing package needs no move.
		const moved = await directoryExists(directory);
		if (moved) await rename(directory, staging);

		const updatedLockfile: PluginLockfile = { ...lockfile, plugins: { ...lockfile.plugins } };
		Reflect.deleteProperty(updatedLockfile.plugins, pluginId);

		try {
			// awaits: sequential — the record is dropped before the staged copy is backed up and removed
			await this.lockfileStore.write(updatedLockfile);
			await backupMutableConfig(staging, this.pluginsDirectory, pluginId);
			await removeTree(staging);
		} catch (error) {
			// The restored record is written before the package is renamed back, and each step
			// is attempted independently: startup recovery needs the record to put the staged
			// package back, so a failed rename must neither skip the record nor mask the
			// failure that sent the uninstall here.
			const restoreFailures: unknown[] = [];
			try {
				await this.lockfileStore.write(lockfile);
			} catch (restoreError) {
				restoreFailures.push(restoreError);
			}
			try {
				if (moved && (await directoryExists(staging))) await rename(staging, directory);
			} catch (restoreError) {
				restoreFailures.push(restoreError);
			}
			if (restoreFailures.length > 0) {
				throw new AggregateError(restoreFailures, "Uninstalling the plugin failed and restoring its record and package also failed", {
					cause: error,
				});
			}

			throw error;
		}

		if (record.previous) {
			const previous = record.previous;
			await this.removeAfterCommit("Could not remove the uninstalled rollback point", () => this.removeRollbackPoint(previous));
		}

		return record;
	}

	private async setAdminFlag(pluginId: string, flag: AdminFlag, value: boolean): Promise<void> {
		const lockfile = await this.lockfileStore.read();
		const record = requireRecord(lockfile, pluginId);
		if (record[flag] === value) return;

		await this.lockfileStore.write({ ...lockfile, plugins: { ...lockfile.plugins, [pluginId]: { ...record, [flag]: value } } });
	}
}

/** The plugin a staging directory belongs to, from its `<prefix><pluginId>-<uuid>` name. */
function stagingPluginId(directoryName: string, prefix: string): string | undefined {
	if (!directoryName.startsWith(prefix)) return undefined;

	const stagingName = directoryName.slice(prefix.length);
	const suffix = STAGING_UUID_SUFFIX.exec(stagingName)?.[0];
	if (suffix === undefined) return undefined;

	const pluginId = stagingName.slice(0, stagingName.length - suffix.length);

	return pluginId === "" ? undefined : pluginId;
}

/** The most recently touched staging entry; callers pass a non-empty list. */
async function newestStagingEntry(pluginsDirectory: string, entries: DirectoryEntry[]): Promise<DirectoryEntry> {
	let newest: DirectoryEntry | undefined;
	let newestMtimeMs = -1;
	for (const entry of entries) {
		const stats = await statWithTimeout(join(pluginsDirectory, entry.name));
		if (stats.mtimeMs > newestMtimeMs) {
			newest = entry;
			newestMtimeMs = stats.mtimeMs;
		}
	}
	if (newest === undefined) throw new Error("newestStagingEntry requires at least one entry");

	return newest;
}

function requireRecord(lockfile: PluginLockfile, pluginId: string): InstalledPluginRecord {
	const record = lockfile.plugins[pluginId];
	if (!record) {
		throw new DomainError("validation", `Plugin ${pluginId} is not installed`, {
			code: "plugin.not_installed",
			params: { plugin: pluginId },
		});
	}

	return record;
}

/** Copies the source into staging and checks the copy is the same, symlink-free plugin. */
async function stagePackage(source: string, stagingDirectory: string, manifest: { id: string; version: string }): Promise<void> {
	// awaits: sequential — the staged copy is checked before anything reads from it
	await cp(source, stagingDirectory, { recursive: true, verbatimSymlinks: true, errorOnExist: true });
	await assertNoSymbolicLinks(stagingDirectory, verificationConcurrency());

	// The staged copy is compared against the manifest the install started
	// with — a cached read would hide a manifest that changed meanwhile.
	const installedManifest = await loadPluginManifest(stagingDirectory, { fresh: true });
	if (installedManifest.id !== manifest.id || installedManifest.version !== manifest.version) {
		throw new DomainError("validation", "Plugin manifest changed while the package was being installed", {
			code: "plugin.manifest_changed",
		});
	}
}
