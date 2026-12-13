import { join } from "node:path";
import type { PluginManifest } from "@reelvault/sdk/plugin";
import { serverConfig } from "@/config/server/server.config";
import { loadPluginManifest } from "@/plugins/lifecycle/plugin.manifest";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { directoryExists, listDirectories } from "@/utils/filesystem/directory.utils";

/** `node_modules` (the SDK runtime shim) and dot-directories are never plugin packages. */
export function isPluginDirectoryName(name: string): boolean {
	return name !== "node_modules" && !name.startsWith(".");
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
		const dirNames = (await listDirectories(pluginsDirectory)).filter((name) => isPluginDirectoryName(name));
		const knownDirectories = new Set(this.entries.values());
		const manifests = new Map<string, PluginManifest | undefined>();
		await mapConcurrent(dirNames, serverConfig.plugins.lifecycle.loadConcurrency, async (dirName) => {
			if (knownDirectories.has(dirName)) return;

			try {
				const manifest = await loadPluginManifest(join(pluginsDirectory, dirName));
				manifests.set(dirName, manifest);
				this.entries.set(manifest.id, dirName);
			} catch {
				manifests.set(dirName, undefined);
				// Not a loadable plugin directory — ignore.
			}
		});

		return { directories: dirNames, manifests };
	}
}
