import { join } from "node:path";

import type { PluginManifest } from "@reelvault/sdk/plugin";

import { serverConfig } from "@/config/server/server.config";
import { loadPluginManifest } from "@/plugins/lifecycle/plugin.manifest";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { directoryExists, listDirectories } from "@/utils/filesystem/directory.utils";
import { createLogger } from "@/utils/logging/logger.utils";

const logger = createLogger("PluginDirectory");
/** Mirrors the SDK's plugin-id rule so directory validation does not depend on an unpublished export. */
const PLUGIN_DIRECTORY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isSupportDirectoryName(name: string): boolean {
	return name === "node_modules" || name.startsWith(".");
}

/** `node_modules` (the SDK runtime shim), dot-directories and names no plugin id can match are never packages. */
export function isPluginDirectoryName(name: string): boolean {
	return !isSupportDirectoryName(name) && PLUGIN_DIRECTORY_ID_PATTERN.test(name);
}

/** Logs stray directories whose names cannot match a plugin id, once per scan. */
export function warnInvalidPluginDirectoryNames(names: readonly string[]): void {
	for (const name of names) {
		if (isSupportDirectoryName(name) || PLUGIN_DIRECTORY_ID_PATTERN.test(name)) continue;
		logger.warn("Skipping plugin directory with an unsupported name", { directory: name });
	}
}

/** Id→directory-name index over the plugins root, built from manifests and refreshed on demand. */
export class PluginDirectoryIndex {
	private readonly entries = new Map<string, string>();

	get(pluginId: string): string | undefined {
		return this.entries.get(pluginId);
	}

	set(pluginId: string, directoryName: string): void {
		this.entries.set(pluginId, directoryName);
	}

	delete(pluginId: string): void {
		this.entries.delete(pluginId);
	}

	/** Resolves a plugin id to its directory name, refreshing the index when the entry is missing or stale. */
	async resolve(pluginId: string, pluginsDirectory: string): Promise<string | undefined> {
		const indexed = this.entries.get(pluginId);
		if (indexed) {
			if (await directoryExists(join(pluginsDirectory, indexed))) return indexed;

			this.entries.delete(pluginId);
		}

		await this.refresh(pluginsDirectory);

		return this.entries.get(pluginId);
	}

	/**
	 * Reads every plugin manifest once to build the id→directory index used by
	 * id-based lookups. Returns the plugin directories it found, so the caller
	 * does not scan the plugins root a second time, together with the manifests
	 * it read (keyed by directory name; `undefined` when unreadable) so the
	 * caller does not read them again. Directories already indexed are skipped
	 * and absent from the map — the caller reads those itself.
	 */
	async refresh(pluginsDirectory: string): Promise<{ directories: string[]; manifests: Map<string, PluginManifest | undefined> }> {
		const allDirectories = await listDirectories(pluginsDirectory);
		warnInvalidPluginDirectoryNames(allDirectories);
		const dirNames = allDirectories.filter((name) => isPluginDirectoryName(name)).toSorted((left, right) => left.localeCompare(right));
		const knownDirectories = new Set(this.entries.values());
		const manifests = new Map<string, PluginManifest | undefined>();
		await mapConcurrent(dirNames, serverConfig.plugins.lifecycle.loadConcurrency, async (dirName) => {
			if (knownDirectories.has(dirName)) return;

			try {
				manifests.set(dirName, await loadPluginManifest(join(pluginsDirectory, dirName)));
			} catch {
				manifests.set(dirName, undefined);
				// Not a loadable plugin directory — ignore.
			}
		});
		// Apply results in sorted directory order so duplicate ids always resolve to the same winner.
		for (const dirName of dirNames) {
			const manifest = manifests.get(dirName);
			if (!manifest) continue;
			const existing = this.entries.get(manifest.id);
			if (existing && existing !== dirName) {
				logger.warn("Duplicate plugin directory; keeping the first", { pluginId: manifest.id, kept: existing, ignored: dirName });
				continue;
			}
			this.entries.set(manifest.id, dirName);
		}

		return { directories: dirNames, manifests };
	}
}
