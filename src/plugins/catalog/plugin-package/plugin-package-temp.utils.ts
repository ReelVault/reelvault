import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { isMissingFile } from "@/utils/errors/domain.errors";
import { type DirectoryEntry, readDirectoryEntries, removeTree } from "@/utils/filesystem/directory.utils";
import { statWithTimeout } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";

const logger = createLogger("PluginPackageTemp");
/** Every package staging directory the fetchers and extractors create carries this prefix. */
const PLUGIN_PACKAGE_TEMP_PREFIX = "reelvault-plugin-";
/**
 * A download or extraction window is bounded by its own size limit and timeout, so a staging directory
 * far older than a day was abandoned by a dead process, not one still being filled.
 */
const ABANDONED_PACKAGE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Plugin package staging lives under the configured data root, not `os.tmpdir()`.
 * Many NAS/container hosts mount `/tmp` as tmpfs, so a 200-512 MB package would
 * consume RAM instead of disk.
 */
export async function pluginPackageTempDirectory(prefix: string): Promise<string> {
	const root = join(serverConfig.paths.tasks, "plugin-packages");
	await mkdir(root, { recursive: true });

	return await mkdtemp(join(root, prefix));
}

/**
 * Removes package staging directories a dead process left behind. Each download, extraction and archive
 * upload stages a full package copy (up to hundreds of megabytes) under the root and removes it in
 * process; a process that dies mid-window leaves the copy forever. Best-effort: a directory that cannot
 * be statted or removed is logged and skipped, and a fresh one (a live download or extraction) is never
 * touched. Runs at boot, before any new package operation starts.
 */
export async function sweepAbandonedPluginPackageDirectories(rootDirectory?: string): Promise<void> {
	const root = rootDirectory ?? join(serverConfig.paths.tasks, "plugin-packages");

	let entries: DirectoryEntry[];
	try {
		entries = await readDirectoryEntries(root);
	} catch (error) {
		if (isMissingFile(error)) return;

		throw error;
	}

	const stagingEntries = entries.filter((entry) => entry.isDirectory && entry.name.startsWith(PLUGIN_PACKAGE_TEMP_PREFIX));
	if (stagingEntries.length === 0) return;

	await mapConcurrent(stagingEntries, systemResourcesService.getIoConcurrency(), async (entry) => {
		const path = join(root, entry.name);
		try {
			const stats = await statWithTimeout(path);
			if (Date.now() - stats.mtimeMs <= ABANDONED_PACKAGE_MAX_AGE_MS) return;

			await removeTree(path);
			logger.info("Removed abandoned plugin package staging directory", { directory: entry.name });
		} catch (error) {
			if (isMissingFile(error)) return;

			logger.warn("Failed to sweep abandoned plugin package staging directory", { directory: entry.name, error });
		}
	});
}
