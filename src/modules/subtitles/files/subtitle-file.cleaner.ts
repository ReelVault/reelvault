import { dirname, resolve } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { resolveConfinedLibraryFilePath } from "@/services/libraries/libraries.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { type DeleteFileOutcome, deleteFileWithOutcome } from "@/utils/filesystem/file.utils";
import { isSubpath } from "@/utils/filesystem/path.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import { subtitleVttLocations } from "./subtitle-storage.utils";

interface SubtitleRowReference {
	type: string;
	filePath: string | null;
}

interface ServiceDependencies {
	deleteFile: (path: string) => Promise<DeleteFileOutcome>;
	getIoConcurrency: () => number;
	subtitlesPath: () => string;
	isAllowedLibraryPath: (path: string) => Promise<boolean>;
}

const defaultDependencies: ServiceDependencies = {
	deleteFile: (path) => deleteFileWithOutcome(path),
	getIoConcurrency: () => systemResourcesService.getIoConcurrency(),
	subtitlesPath: () => serverConfig.paths.subtitles,
	isAllowedLibraryPath: async (path) => (await resolveConfinedLibraryFilePath(path)) !== undefined,
};

interface SubtitleVttDeleteParams {
	readonly subtitlesRoot: string;
	readonly subtitleId: string;
	readonly mediaFilePath?: string | null | undefined;
	readonly deleteFile: (path: string) => Promise<DeleteFileOutcome>;
	readonly ioConcurrency?: number | (() => number) | undefined;
}

/** Every rendition path of one subtitle that stays inside its allowed root. */
function confinedVttPaths(subtitlesRoot: string, mediaFilePath: string | null | undefined, subtitleId: string): string[] {
	return subtitleVttLocations(subtitlesRoot, mediaFilePath, subtitleId)
		.filter((location) => isSubpath(location.path, location.root))
		.map((location) => location.path);
}

/**
 * Deletes every known rendition of one subtitle, confined to the subtitles and
 * sidecar roots. True only when every rendition is gone: the delete outcome
 * already tells an already-missing file from a refused unlink, matching the
 * rule callers apply to the subtitle's own files.
 */
export async function deleteSubtitleVttArtifacts(params: SubtitleVttDeleteParams): Promise<boolean> {
	const paths = confinedVttPaths(params.subtitlesRoot, params.mediaFilePath, params.subtitleId);
	const results = await mapConcurrent(
		paths,
		params.ioConcurrency ?? (() => systemResourcesService.getIoConcurrency()),
		async (path) => (await params.deleteFile(path)) !== "failed",
	);

	return results.every(Boolean);
}

export class SubtitleFileCleaner {
	readonly serviceName = "SubtitleFileCleaner";
	readonly logger = createLogger("SubtitleFileCleaner");

	private readonly dependencies: ServiceDependencies;

	constructor(dependencies: ServiceDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	/** Drops only the extracted WebVTT cache for a subtitle — used when a row update invalidates its content. */
	async deleteExtractedVtt(subtitleId: string, mediaFilePath?: string | null): Promise<void> {
		await deleteSubtitleVttArtifacts({
			subtitlesRoot: this.dependencies.subtitlesPath(),
			subtitleId,
			mediaFilePath,
			deleteFile: this.dependencies.deleteFile,
			ioConcurrency: this.dependencies.getIoConcurrency,
		});
	}

	async deleteArtifacts(subtitleId: string, subtitle: SubtitleRowReference, mediaFilePath?: string | null): Promise<void> {
		const subtitlesPath = this.dependencies.subtitlesPath();
		const paths = confinedVttPaths(subtitlesPath, mediaFilePath, subtitleId);
		if (subtitle.type === "external" && subtitle.filePath) {
			const sourcePath = resolve(subtitle.filePath);
			if (isSubpath(sourcePath, subtitlesPath)) {
				paths.push(sourcePath);
			} else if (
				mediaFilePath &&
				isSubpath(sourcePath, dirname(resolve(mediaFilePath))) &&
				// Sidecar subtitles live beside their video; delete them only when
				// that video belongs to an active library.
				(await this.dependencies.isAllowedLibraryPath(mediaFilePath))
			) {
				paths.push(sourcePath);
			}
		}
		await mapConcurrent(paths, this.dependencies.getIoConcurrency(), async (path) => {
			await this.dependencies.deleteFile(path);
		});
	}
}

export const subtitleFileCleaner = new SubtitleFileCleaner();
