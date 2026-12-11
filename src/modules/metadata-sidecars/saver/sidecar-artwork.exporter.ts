import { join } from "node:path";
import type { ImageQuality } from "@reelvault/sdk/common";
import { reencodeImage } from "@/integrations/sharp/sharp.actions";
import {
	EXPORTED_TITLE_BACKDROP_NAME,
	EXPORTED_TITLE_POSTER_NAME,
	episodeThumbFileName,
	SEASON_POSTER_SUFFIX,
} from "@/modules/metadata-sidecars/files/artwork.constants";
import { writeSidecarFileIfChanged } from "@/modules/metadata-sidecars/sidecar-storage.utils";
import { imageRepository } from "@/repositories/images/images.repository";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { errorMessage } from "@/utils/errors/domain.errors";
import { fileStatSignature, fileVersionSignature, getFileStats } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { assertEpisodeBaseName, seasonFileName } from "./sidecar-path.policy";

const JPEG_QUALITY: ImageQuality = 85;

/**
 * Signatures of the last successful export per target file. Metadata mutations
 * re-save constantly; when both the source and the exported file are unchanged
 * (size + mtime), the re-encode is skipped entirely. A target replaced or a
 * source updated changes its signature and forces a fresh export. Bounded; a
 * deleted target misses and is re-exported.
 */
const exportStamps = new MemoryCache<{ sourceSignature: string; targetSignature: string }>({
	ttlMs: -1,
	maxSize: 2048,
	name: "sidecar-artwork-export",
});

type ReencodeImage = (input: Buffer | string, quality: ImageQuality, signal?: AbortSignal) => Promise<Buffer>;
type VersionSignature = (path: string) => Promise<string>;

interface SidecarArtworkExporterDependencies {
	reencodeImage: ReencodeImage;
	/** Injectable so a scan can count the stats an artwork export issues. */
	versionSignature?: VersionSignature | undefined;
}

const defaultDependencies: SidecarArtworkExporterDependencies = {
	reencodeImage: (input, quality, signal) => reencodeImage(input, quality, signal),
};

interface TitleArtworkInput {
	readonly metadataId: string;
	readonly directory: string;
}

interface SeasonArtworkInput {
	readonly imageId: string | null | undefined;
	readonly directory: string;
	readonly seasonNumber: number;
}

interface EpisodeArtworkInput {
	readonly imageId: string | null | undefined;
	readonly directory: string;
	readonly videoBaseName: string;
}

export interface SidecarArtworkWriter {
	saveTitleArtwork(input: { metadataId: string; directory: string }): Promise<readonly string[]>;
	saveSeasonArtwork(input: { imageId: string | null | undefined; directory: string; seasonNumber: number }): Promise<readonly string[]>;
	saveEpisodeArtwork(input: { imageId: string | null | undefined; directory: string; videoBaseName: string }): Promise<readonly string[]>;
}

/**
 * Drops artwork files next to the media under the names Kodi, Plex, Jellyfin
 * and our own scanner discover. Actor portraits are deliberately not exported;
 * logos have no persisted source yet.
 */
export class SidecarArtworkExporter implements SidecarArtworkWriter {
	readonly serviceName = "SidecarArtworkExporter";
	readonly logger = createLogger("SidecarArtworkExporter");

	private readonly dependencies: SidecarArtworkExporterDependencies;

	constructor(dependencies: SidecarArtworkExporterDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	async saveTitleArtwork({ metadataId, directory }: TitleArtworkInput): Promise<readonly string[]> {
		return await this.exportAll(
			this.exportMetadataImage(metadataId, "poster", directory, EXPORTED_TITLE_POSTER_NAME),
			this.exportMetadataImage(metadataId, "backdrop", directory, EXPORTED_TITLE_BACKDROP_NAME),
		);
	}

	async saveSeasonArtwork({ imageId, directory, seasonNumber }: SeasonArtworkInput): Promise<readonly string[]> {
		if (!imageId) return [];

		return await this.exportAll(this.exportImageFile(imageId, join(directory, seasonFileName(seasonNumber, SEASON_POSTER_SUFFIX))));
	}

	async saveEpisodeArtwork({ imageId, directory, videoBaseName }: EpisodeArtworkInput): Promise<readonly string[]> {
		if (!imageId) return [];

		return await this.exportAll(this.exportImageFile(imageId, join(directory, episodeThumbFileName(assertEpisodeBaseName(videoBaseName)))));
	}

	private async exportAll(...writes: Array<Promise<string | undefined>>): Promise<readonly string[]> {
		// One broken image must not fail the whole sidecar batch.
		const settled = await Promise.allSettled(writes);
		const written: string[] = [];
		for (const result of settled) {
			if (result.status === "fulfilled") {
				if (result.value !== undefined) written.push(result.value);
			} else {
				this.logger.warn("Sidecar artwork export failed", { error: errorMessage(result.reason) });
			}
		}

		return written;
	}

	private async exportMetadataImage(
		metadataId: string,
		imageType: "poster" | "backdrop",
		directory: string,
		fileName: string,
	): Promise<string | undefined> {
		const sourcePath = await imageRepository.findMetadataImagePath(metadataId, imageType);
		if (!sourcePath) return undefined;

		return await this.exportFile(sourcePath, join(directory, fileName));
	}

	private async exportImageFile(imageId: string, targetPath: string): Promise<string | undefined> {
		const image = await imageRepository.findForFileRead(imageId);
		if (!image) return undefined;

		return await this.exportFile(image.localPath, targetPath);
	}

	private async exportFile(sourcePath: string, targetPath: string): Promise<string | undefined> {
		const versionSignature = this.dependencies.versionSignature ?? fileVersionSignature;
		const [sourceSignature, targetSignature] = await Promise.all([versionSignature(sourcePath), versionSignature(targetPath)]);
		const cached = exportStamps.get(targetPath);
		// Both files untouched since the last export — nothing to re-encode.
		if (cached && targetSignature !== "" && cached.sourceSignature === sourceSignature && cached.targetSignature === targetSignature) {
			return undefined;
		}

		// Sharp reads the file itself: passing the path keeps the image out of
		// the JavaScript heap.
		const contents = await this.dependencies.reencodeImage(sourcePath, JPEG_QUALITY);
		// Metadata mutations re-save constantly — skip the tmp+rename when the
		// exported bytes are already on disk, and remember the signatures so the
		// next save skips the re-encode too.
		const written = await writeSidecarFileIfChanged(targetPath, contents);
		if (!written) {
			exportStamps.set(targetPath, { sourceSignature, targetSignature });

			return undefined;
		}

		const writtenStats = await getFileStats(targetPath);
		if (writtenStats) exportStamps.set(targetPath, { sourceSignature, targetSignature: fileStatSignature(writtenStats) });

		return targetPath;
	}
}

export const sidecarArtworkExporter = new SidecarArtworkExporter();
