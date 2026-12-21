import { basename, join } from "node:path";

import type { PluginLockfile } from "@/plugins/lifecycle/installer/lockfile.store";
import { directoryExists } from "@/utils/filesystem/directory.utils";

import { isPluginDirectoryName } from "./plugin-directory.indexer";
import { readPluginManifests } from "./plugin-directory.reader";

/**
 * The directory a plugin id lives in.
 *
 * The lockfile record comes first — it records where the installer actually put
 * the plugin, and a manifest scan also sees stale duplicate directories with the
 * same id. A plugin that was dropped on disk is not in the lockfile, so the
 * manifest scan is the fallback.
 */
export async function resolvePluginDirectoryName(
	pluginId: string,
	lockfile: PluginLockfile,
	pluginsDirectory: string,
): Promise<string | undefined> {
	const record = lockfile.plugins[pluginId];
	if (
		record &&
		isPluginDirectoryName(record.directory) &&
		basename(record.directory) === record.directory &&
		(await directoryExists(join(pluginsDirectory, record.directory)))
	) {
		return record.directory;
	}

	for await (const { directoryName, manifest } of readPluginManifests(pluginsDirectory)) {
		if (manifest.id === pluginId) return directoryName;
	}

	return undefined;
}
