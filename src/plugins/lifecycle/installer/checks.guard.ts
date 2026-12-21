import { resolve } from "node:path";

import type { PluginManifest } from "@reelvault/sdk/plugin";

import { systemResourcesService } from "@/config/system-resources.service";
import { loadPluginManifest, resolvePluginEntry } from "@/plugins/lifecycle/plugin.manifest";
import { DomainError } from "@/utils/errors/domain.errors";
import { directoryExists } from "@/utils/filesystem/directory.utils";
import { getFileStats, isRegularFile } from "@/utils/filesystem/file.utils";
import { isSubpath } from "@/utils/filesystem/path.utils";
import { clamp } from "@/utils/math/math.utils";
import { minServerVersionError } from "@/utils/release/semver.utils";

import { calculateDirectoryIntegrityWithSymlinkCheck } from "./directory-hash.utils";
import { LOCKFILE_NAME, type PluginLockfileStore } from "./lockfile.store";
import { assertNoSymbolicLinks } from "./symlink.guard";

/** SHA-256 over large blobs — CPU+disk bound, so concurrency scales with measured capacity. */
export function verificationConcurrency() {
	return clamp(Math.ceil(systemResourcesService.getMetrics().capacity / 2), 1, 8);
}

/** A package directory must exist and contain no symbolic links. */
export async function assertPackageDirectory(directory: string): Promise<void> {
	// awaits: sequential — the directory check decides which error is reported, so it runs first
	await assertDirectory(directory);
	await assertNoSymbolicLinks(directory, verificationConcurrency());
}

/**
 * Verifies an installer-managed package against its lockfile record before it loads.
 * A package with no record was dropped in by hand (or predates the lockfile): there is
 * no recorded integrity to check against, so it loads exactly as it always has. A
 * package whose bytes changed since install — or that cannot be hashed — is refused
 * and stays flagged until it is reinstalled, rolled back, or uninstalled; the record
 * is never rewritten to accept the changed bytes.
 */
export async function assertRecordedIntegrity(input: {
	lockfileStore: PluginLockfileStore;
	pluginId: string;
	pluginDir: string;
	integrityState: { issues: Set<string>; verified: Set<string> };
}): Promise<void> {
	const { lockfileStore, pluginId, pluginDir, integrityState } = input;
	const { issues, verified } = integrityState;
	const record = (await lockfileStore.read()).plugins[pluginId];
	if (!record) {
		issues.delete(pluginId);
		verified.delete(pluginId);

		return;
	}

	let integrity: string;
	try {
		integrity = await calculateDirectoryIntegrityWithSymlinkCheck(pluginDir);
	} catch (error) {
		issues.add(pluginId);
		verified.delete(pluginId);
		throw error;
	}

	if (integrity !== record.integrity) {
		issues.add(pluginId);
		verified.delete(pluginId);
		throw new DomainError("validation", `Plugin ${pluginId} integrity does not match ${LOCKFILE_NAME}`, {
			code: "plugin.integrity_mismatch",
			params: { plugin: pluginId },
		});
	}

	issues.delete(pluginId);
	verified.add(pluginId);
}

/** A plugin id or directory name that has no package on disk is not installed, not a broken package. */
export async function assertInstalledPluginDirectory(directory: string, pluginId: string): Promise<void> {
	if (await directoryExists(directory)) return;

	throw new DomainError("not_found", `Plugin not found: ${pluginId}`, {
		code: "plugin.not_found",
		params: { pluginId },
	});
}
export async function loadInstallableManifest(source: string): Promise<PluginManifest> {
	const manifest = await loadPluginManifest(source);
	const versionError = minServerVersionError(
		manifest.minServerVersion,
		`Plugin ${manifest.id} ${manifest.version}`,
		"plugin.server_too_old",
	);
	if (versionError) throw versionError;
	await assertFile(resolvePluginEntry(source, manifest), "Plugin entrypoint");

	return manifest;
}

export function assertSeparateDirectories(source: string, pluginsDirectory: string): void {
	if (isWithinDirectory(source, pluginsDirectory) || isWithinDirectory(pluginsDirectory, source)) {
		throw new DomainError("validation", "Plugin source directory must not overlap with the destination plugins directory", {
			code: "plugin.source_overlaps_plugins_directory",
		});
	}
}

async function assertDirectory(directory: string): Promise<void> {
	const source = await getFileStats(directory);
	if (!source?.isDirectory())
		throw new DomainError("validation", `Plugin source directory does not exist: ${directory}`, { code: "plugin.source_missing" });
}

async function assertFile(path: string, name: string): Promise<void> {
	if (!(await isRegularFile(path)))
		throw new DomainError("validation", `${name} does not exist: ${path}`, { code: "plugin.entry_missing" });
}

function isWithinDirectory(path: string, directory: string): boolean {
	return resolve(path) === resolve(directory) || isSubpath(path, directory);
}
