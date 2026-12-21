import { join } from "node:path";

import type { ImageQuality } from "@reelvault/sdk/common";

import { type SystemResourcesService, systemResourcesService } from "@/config/system-resources.service";
import type { PosterAndBackdropPaths } from "@/integrations/drizzle-orm/utils/poster-backdrop-paths.reader";
import { reencodeImage } from "@/integrations/sharp/sharp.actions";
import {
	episodeThumbFileName,
	EXPORTED_TITLE_BACKDROP_NAME,
	EXPORTED_TITLE_POSTER_NAME,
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

/** Signatures of the last successful export of one target file. */
export interface SidecarExportStamp {
	sourceSignature: string;
	targetSignature: string;
}

/**
 * Metadata mutations re-save constantly; when both the source and the exported
 * file are unchanged (size + mtime), the re-encode is skipped entirely. A
 * target replaced or a source updated changes its signature and forces a fresh
 * export. Bounded; a deleted target misses and is re-exported.
 *
 * One stamp per exported file, and a title export writes poster + backdrop, so
 * holding a 10,000-title library takes 20,000 stamps; at the previous 2,048 a
 * catalog-wide refresh missed on every unchanged image and re-encoded it
 * (~25 ms poster, ~40 ms backdrop). Measured entry cost is ~400 B (target path
 * plus two short signature strings), so the cap costs ~8 MiB at most: 10,000
 * entries per GiB (~4 MiB, ~0.4% of RAM) up to the cap, reached from 2 GiB;
 * unknown RAM keeps the previous 2,048 floor. Eviction only ever costs a
 * re-encode — the miss path still compares bytes before writing — so a larger
 * library degrades to CPU cost, never to wrong files.
 */
const EXPORT_STAMP_ENTRIES_PER_GIB = 10_000;
const EXPORT_STAMP_MIN_ENTRIES = 2048;
const EXPORT_STAMP_MAX_ENTRIES = 20_000;

export function sidecarExportStampCacheMaxSize(resources: Pick<SystemResourcesService, "getRamScaled">): number {
	return resources.getRamScaled(EXPORT_STAMP_ENTRIES_PER_GIB, EXPORT_STAMP_MIN_ENTRIES, EXPORT_STAMP_MAX_ENTRIES);
}

export interface SidecarExportStampCacheOptions {
	readonly resources?: Pick<SystemResourcesService, "getRamScaled">;
	readonly maxSize?: number;
}

/** The export-stamp cache; injectable so a test can bound it without touching host RAM. */
export function createSidecarExportStampCache(options: SidecarExportStampCacheOptions = {}): MemoryCache<SidecarExportStamp> {
	return new MemoryCache<SidecarExportStamp>({
		ttlMs: -1,
		maxSize: options.maxSize ?? sidecarExportStampCacheMaxSize(options.resources ?? systemResourcesService),
		name: "sidecar-artwork-export",
	});
}

const exportStamps = createSidecarExportStampCache();

type ReencodeImage = (input: Buffer | string, quality: ImageQuality, signal?: AbortSignal) => Promise<Buffer>;
type VersionSignature = (path: string) => Promise<string>;

interface SidecarArtworkExporterDependencies {
	reencodeImage: ReencodeImage;
	/** Injectable so a scan can count the stats an artwork export issues. */
	versionSignature?: VersionSignature | undefined;
	/** Injectable so a test can bound the stamp cache instead of the host-sized one. */
	stampCache?: MemoryCache<SidecarExportStamp> | undefined;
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
		let paths: PosterAndBackdropPaths;
		try {
			paths = await imageRepository.findPosterAndBackdropPaths(metadataId);
		} catch (error) {
			// A failed lookup must not fail the sidecar batch, as the per-type lookups did not.
			this.logger.warn("Sidecar artwork export failed", { error: errorMessage(error) });

			return [];
		}

		return await this.exportAll(
			this.exportMetadataImage(paths.poster, directory, EXPORTED_TITLE_POSTER_NAME),
			this.exportMetadataImage(paths.backdrop, directory, EXPORTED_TITLE_BACKDROP_NAME),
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

	private async exportMetadataImage(sourcePath: string | undefined, directory: string, fileName: string): Promise<string | undefined> {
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
		const stampCache = this.dependencies.stampCache ?? exportStamps;
		const [sourceSignature, targetSignature] = await Promise.all([versionSignature(sourcePath), versionSignature(targetPath)]);
		const cached = stampCache.get(targetPath);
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
			stampCache.set(targetPath, { sourceSignature, targetSignature });

			return undefined;
		}

		const writtenStats = await getFileStats(targetPath);
		if (writtenStats) stampCache.set(targetPath, { sourceSignature, targetSignature: fileStatSignature(writtenStats) });

		return targetPath;
	}
}

export const sidecarArtworkExporter = new SidecarArtworkExporter();
