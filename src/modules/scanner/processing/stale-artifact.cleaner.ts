import { dirname, resolve } from "node:path";

import type { PluginEventInput } from "@reelvault/sdk/plugin";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { deleteSubtitleVttArtifacts } from "@/modules/subtitles/files/subtitle-file.cleaner";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { type LibraryPathCleanupItem, mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { mediaArtifactsService } from "@/services/artifacts/media-artifacts.service";
import { resolveConfinedLibraryFilePath } from "@/services/libraries/libraries.utils";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { deleteFile, getFileStats } from "@/utils/filesystem/file.utils";
import { isSubpath } from "@/utils/filesystem/path.utils";
import { createLogger } from "@/utils/logging/logger.utils";

/** The cleaner's boundaries: the plugin event sink and its subscriber gate, the subtitles root and the host I/O budget. */
interface ServiceDependencies {
	getIoConcurrency: () => number;
	subtitlesPath: () => string;
	hasMediaUnavailableSubscribers: () => boolean;
	emitMediaUnavailable: (input: PluginEventInput<"media.file.unavailable">) => Promise<void>;
}

const defaultDependencies: ServiceDependencies = {
	getIoConcurrency: () => systemResourcesService.getIoConcurrency(),
	subtitlesPath: () => serverConfig.paths.subtitles,
	hasMediaUnavailableSubscribers: () => pluginEventBus.hasSubscribers("media.file.unavailable"),
	emitMediaUnavailable: (input) => pluginEventBus.emit("media.file.unavailable", input),
};

/**
 * Purges database rows and sidecar artifacts for media files confirmed removed
 * from disk. Files go first, per record: a record whose files could not be
 * removed keeps its row, so the next scan re-reports the path and retries
 * instead of orphaning storage files no sweeper scans. Only subtitle
 * artifacts under the configured subtitles root are deleted — anything else
 * stays untouched.
 */
export class StaleArtifactCleaner {
	readonly serviceName = "StaleArtifactCleaner";
	readonly logger = createLogger("StaleArtifactCleaner");

	private readonly dependencies: ServiceDependencies;

	constructor(dependencies: ServiceDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	async cleanup(libraryId: string, removedFiles: string[], signal?: AbortSignal): Promise<void> {
		throwIfAborted(signal);
		this.logger.info(`Removing ${removedFiles.length} files no longer on disk`, { count: removedFiles.length });

		const { getIoConcurrency, subtitlesPath, hasMediaUnavailableSubscribers, emitMediaUnavailable } = this.dependencies;
		const items = await mediaRepository.getCleanupByLibraryAndPaths(libraryId, removedFiles);
		const subtitlesRoot = subtitlesPath();

		const outcomes = await mapConcurrent(
			items,
			getIoConcurrency(),
			async (item) => {
				try {
					return await this.removeItemFiles(item, subtitlesRoot, signal);
				} catch (error) {
					// An abort is not this record's failure to log: it stops the whole cleanup.
					if (signal?.aborted) throw error;

					this.logger.warn("Failed to remove stale artifacts; keeping the media record for the next scan", {
						libraryId,
						mediaFileId: item.id,
						error,
					});

					return false;
				}
			},
			signal,
		);

		const removedItems = items.filter((_, index) => outcomes[index]);
		if (removedItems.length > 0) await mediaRepository.deleteByIds(removedItems.map((item) => item.id));

		// One event per removed file, only once its row is gone. Awaiting each
		// plugin handler in sequence multiplies hook timeouts across large
		// removals, so events fan out up to the I/O budget; with no subscriber
		// the loop is skipped — the deletions above are unaffected.
		if (hasMediaUnavailableSubscribers()) {
			await mapConcurrent(
				removedItems,
				getIoConcurrency(),
				async (item) => {
					try {
						await emitMediaUnavailable({ libraryId, mediaFileId: item.id });
					} catch (error) {
						this.logger.warn("Failed to emit media.file.unavailable", { libraryId, mediaFileId: item.id, error });
					}
				},
				signal,
			);
		}

		await mediaArtifactsService.invalidateByteTotals();
		librariesRepository.clearStatsCache();
		this.logger.info("Removed stale media records", { libraryId, count: removedItems.length });
	}

	/** Removes every file of one record; false when any removal refused (the record then stays for a retry). */
	private async removeItemFiles(item: LibraryPathCleanupItem, subtitlesRoot: string, signal?: AbortSignal): Promise<boolean> {
		const { getIoConcurrency } = this.dependencies;
		const removedStorage = await mapConcurrent(
			item.cleanup.artifactStorageKeys,
			getIoConcurrency(),
			(storageKey) => mediaArtifactsService.removeStorageFile(storageKey),
			signal,
		);
		let allRemoved = removedStorage.every(Boolean);

		const sidecarRoot = item.cleanup.subtitleFilePaths.length > 0 ? dirname(resolve(item.filePath)) : undefined;
		const sidecarAllowed = sidecarRoot !== undefined && (await resolveConfinedLibraryFilePath(item.filePath)) !== undefined;
		for (const filePath of item.cleanup.subtitleFilePaths) {
			if (!filePath) continue;
			const resolvedPath = resolve(filePath);
			const allowed =
				isSubpath(resolvedPath, subtitlesRoot) || (sidecarRoot !== undefined && sidecarAllowed && isSubpath(resolvedPath, sidecarRoot));
			if (allowed && !(await this.removeSubtitleFile(resolvedPath))) allRemoved = false;
		}

		const mediaPathBySubtitleId = new Map(
			item.cleanup.subtitleMediaFilePaths.map((reference) => [reference.subtitleId, reference.mediaFilePath]),
		);
		for (const id of item.cleanup.subtitleIds) {
			const removedVtt = await deleteSubtitleVttArtifacts({
				subtitlesRoot,
				subtitleId: id,
				mediaFilePath: mediaPathBySubtitleId.get(id),
				deleteFile,
			});
			if (!removedVtt) allRemoved = false;
		}

		return allRemoved;
	}

	private async removeSubtitleFile(filePath: string): Promise<boolean> {
		if (await deleteFile(filePath)) return true;

		return (await getFileStats(filePath)) === null;
	}
}

export const staleArtifactCleaner = new StaleArtifactCleaner();
