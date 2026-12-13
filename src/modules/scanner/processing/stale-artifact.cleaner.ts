import type { PluginEventInput } from "@reelvault/sdk/plugin";
import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { deleteSubtitleVttArtifacts } from "@/modules/subtitles/files/subtitle-file.cleaner";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { mediaArtifactsService } from "@/services/artifacts/media-artifacts.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { deleteFile } from "@/utils/filesystem/file.utils";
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
 * from disk. Only subtitle artifacts under the configured subtitles root are
 * deleted — anything else stays untouched.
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
		const cleanup = await mediaRepository.deleteByLibraryAndPathsAndGetCleanup(libraryId, removedFiles);
		// One event per removed file; awaiting each plugin handler in sequence
		// multiplies hook timeouts across large removals. With no subscriber the
		// whole loop is skipped — the deletions below are unaffected.
		if (hasMediaUnavailableSubscribers()) {
			await mapConcurrent(
				cleanup.removedMediaFiles,
				getIoConcurrency(),
				(removed) => emitMediaUnavailable({ libraryId, mediaFileId: removed.id }),
				signal,
			);
		}

		const subtitlesRoot = subtitlesPath();
		const removals: Array<() => Promise<unknown>> = [() => mediaArtifactsService.removeStorageFiles(cleanup.artifactStorageKeys)];
		for (const filePath of cleanup.subtitleFilePaths) {
			if (filePath && isSubpath(filePath, subtitlesRoot)) {
				removals.push(() => deleteFile(filePath));
			}
		}

		const mediaPathBySubtitleId = new Map(
			(cleanup.subtitleMediaFilePaths ?? []).map((reference) => [reference.subtitleId, reference.mediaFilePath]),
		);
		for (const id of cleanup.subtitleIds) {
			removals.push(() =>
				deleteSubtitleVttArtifacts({
					subtitlesRoot,
					subtitleId: id,
					mediaFilePath: mediaPathBySubtitleId.get(id),
					deleteFile,
				}),
			);
		}

		await mapConcurrent(removals, getIoConcurrency(), (removal) => removal(), signal);
		mediaArtifactsService.invalidateByteTotals();
		librariesRepository.clearStatsCache();
		this.logger.info("Removed stale media records", { libraryId, count: removedFiles.length });
	}
}

export const staleArtifactCleaner = new StaleArtifactCleaner();
