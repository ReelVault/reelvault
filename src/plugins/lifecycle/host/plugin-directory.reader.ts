import { join } from "node:path";

import type { PluginManifest } from "@reelvault/sdk/plugin";

import { loadPluginManifest } from "@/plugins/lifecycle/plugin.manifest";
import { listDirectories } from "@/utils/filesystem/directory.utils";

import { isPluginDirectoryName, warnInvalidPluginDirectoryNames } from "./plugin-directory.indexer";

/**
 * Walks the plugins root and yields every loadable manifest with its directory.
 * An unreadable or non-plugin directory is skipped; callers that need a first
 * match or duplicate cleanup share this one walk.
 */
export async function* readPluginManifests(pluginsDirectory: string): AsyncGenerator<{ directoryName: string; manifest: PluginManifest }> {
	const directories = await listDirectories(pluginsDirectory);
	warnInvalidPluginDirectoryNames(directories);
	for (const directoryName of directories
		.filter((name) => isPluginDirectoryName(name))
		.toSorted((left, right) => left.localeCompare(right))) {
		try {
			yield { directoryName, manifest: await loadPluginManifest(join(pluginsDirectory, directoryName)) };
		} catch {
			// Not a loadable plugin directory — ignore.
		}
	}
}
