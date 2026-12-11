import { serverConfig } from "@/config/server/server.config";
import { deleteFile } from "@/utils/filesystem/file.utils";
import { isSubpath } from "@/utils/filesystem/path.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { subtitleVttLocations } from "./subtitle-storage.utils";

interface SubtitleRowReference {
	type: string;
	filePath: string | null;
}

interface ServiceDependencies {
	deleteFile: (path: string) => Promise<boolean>;
	subtitlesPath: () => string;
}

const defaultDependencies: ServiceDependencies = {
	deleteFile: (path) => deleteFile(path),
	subtitlesPath: () => serverConfig.paths.subtitles,
};

interface SubtitleVttDeleteParams {
	readonly subtitlesRoot: string;
	readonly subtitleId: string;
	readonly mediaFilePath?: string | null | undefined;
	readonly deleteFile: (path: string) => Promise<boolean>;
}

/** Deletes every known rendition of one subtitle, confined to the subtitles and sidecar roots. */
export async function deleteSubtitleVttArtifacts(params: SubtitleVttDeleteParams): Promise<void> {
	for (const location of subtitleVttLocations(params.subtitlesRoot, params.mediaFilePath, params.subtitleId)) {
		if (isSubpath(location.path, location.root)) await params.deleteFile(location.path);
	}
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
		});
	}

	async deleteArtifacts(subtitleId: string, subtitle: SubtitleRowReference, mediaFilePath?: string | null): Promise<void> {
		const subtitlesPath = this.dependencies.subtitlesPath();
		await deleteSubtitleVttArtifacts({
			subtitlesRoot: subtitlesPath,
			subtitleId,
			mediaFilePath,
			deleteFile: this.dependencies.deleteFile,
		});
		if (subtitle.type === "external" && subtitle.filePath && isSubpath(subtitle.filePath, subtitlesPath)) {
			await this.dependencies.deleteFile(subtitle.filePath);
		}
	}
}

export const subtitleFileCleaner = new SubtitleFileCleaner();
