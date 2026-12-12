import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { IMAGE_MANIFEST_GRACE_MS } from "@/config/definitions/images.definitions";
import { serverConfig } from "@/config/server/server.config";
import { MINUTE } from "@/config/server/server.constants";
import { systemResourcesService } from "@/config/system-resources.service";
import { optimizeImageWithInfo } from "@/integrations/sharp/sharp.actions";
import type { SharpImageOptions } from "@/integrations/sharp/sharp.types";
import { imageCacheEviction } from "@/modules/images/cache/image-cache.eviction";
import { sourceVersionCache } from "@/modules/images/cache/source-version.cache";
import { getOptimizedImageCacheDir, getRegisteredImageIdFromCacheKey } from "@/modules/images/image-cache-key.utils";
import { clearImageVariantCache, forgetImageVariant } from "@/modules/images/image-variant.cache";
import { imageRepository } from "@/repositories/images/images.repository";
import { listManifestProtectedPaths } from "@/services/images/image-manifest.utils";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { directoryExists, scanFilesWithStats } from "@/utils/filesystem/directory.utils";
import { deleteFile, getFileStats, writeFileAtomic } from "@/utils/filesystem/file.utils";
import { normalizePath } from "@/utils/filesystem/path.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { BatchGarbageCollector } from "@/utils/memory/mem.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

export type ImageOptimizationOutcome = "reoptimized" | "kept" | "missing" | "skipped";

export interface PurgeOrphanedImagesResult {
	scannedCount: number;
	deletedCount: number;
	freedBytes: number;
	/** Files a valid manifest still names; they stay available for adoption. */
	manifestCandidates: string[];
	/** Files the sweep considers orphaned, including those left alone by a dry run. */
	orphanCandidates: string[];
}

export interface PurgeOptimizedCacheResult {
	removedFiles: number;
	freedBytes: number;
}

class ImageMaintenanceService {
	readonly serviceName = "ImageMaintenanceService";
	readonly logger = createLogger("ImageMaintenanceService");

	private readonly gc = new BatchGarbageCollector();

	/**
	 * Deletes the optimized copies under `images/.cache`. Originals stay, and a copy requested again is rebuilt from its
	 * original, so a purge only costs the next requests a rebuild.
	 */
	async purgeOptimizedCache(): Promise<PurgeOptimizedCacheResult> {
		return await runSafely(this, "purgeOptimizedCache", async () => {
			const cacheDir = getOptimizedImageCacheDir();
			let names: string[] = [];
			if (await directoryExists(cacheDir)) {
				names = await readdir(cacheDir);
			}
			const ioConcurrency = systemResourcesService.getIoConcurrency();
			const files = (
				await mapConcurrent(names, ioConcurrency, async (name) => {
					const path = join(cacheDir, name);
					const stats = await getFileStats(path);

					return stats?.isFile() ? { path, size: stats.size } : null;
				})
			).filter((file): file is { path: string; size: number } => file !== null);

			const removedSizes = await mapConcurrent(files, ioConcurrency, async (file) => ((await deleteFile(file.path)) ? file.size : null));
			const removed = removedSizes.filter((size): size is number => size !== null);

			imageCacheEviction.forget(cacheDir);
			// Descriptors hold a BunFile and stat of the files just removed; a kept
			// descriptor would serve a deleted path until its TTL expires.
			clearImageVariantCache();

			return { removedFiles: removed.length, freedBytes: removed.reduce((sum, size) => sum + size, 0) };
		});
	}

	async purgeOrphanedImages(
		options: { minAgeMs?: number; dryRun?: boolean | undefined } = {},
		signal?: AbortSignal,
	): Promise<PurgeOrphanedImagesResult> {
		return await runSafely(
			this,
			"purgeOrphanedImages",
			async () => {
				throwIfAborted(signal);
				const minAgeMs = options.minAgeMs ?? 10 * MINUTE;
				const now = Date.now();

				const imagesDir = serverConfig.paths.images;

				if (!(await directoryExists(imagesDir))) {
					return { scannedCount: 0, deletedCount: 0, freedBytes: 0, manifestCandidates: [], orphanCandidates: [] };
				}

				// The storage sweep, the manifest listing and the directory walk are
				// independent reads; the sweep yields between pages, so the walk
				// progresses while it runs.
				// dot: true — the images root owns dot-dirs (.tmp/.cache) whose stale
				// files this sweep is responsible for.
				const [localPaths, manifestPaths, scannedFiles] = await Promise.all([
					imageRepository.findAllImageLocalPaths(),
					listManifestProtectedPaths(imagesDir),
					scanFilesWithStats(imagesDir, ["webp", "jpeg", "jpg", "png", "tmp"], 10, signal, { dot: true }),
				]);

				// A `.cache/` entry is purgeable only when its filename prefix has
				// no image row. Probe just the prefixes on disk instead of loading
				// every image id.
				const cacheImageIdPrefixes = this.collectCacheImageIdPrefixes(scannedFiles, now, minAgeMs, signal);
				const existingImageIds = await imageRepository.findExistingImageIds([...cacheImageIdPrefixes]);

				let deletedCount = 0;
				let freedBytes = 0;
				const manifestCandidates: string[] = [];
				const orphanCandidates: string[] = [];
				const purgeable: Array<{ filePath: string; size: number }> = [];

				for (const entry of scannedFiles) {
					throwIfAborted(signal);
					if (!this.shouldPurgeFile(entry.filePath, entry.mtimeMs, { now, minAgeMs, localPaths, existingImageIds })) continue;

					// Manifests are written before the database row: keep their blobs
					// long enough for adoption to recreate it after a reset.
					if (manifestPaths.has(normalizePath(entry.filePath)) && now - entry.mtimeMs < IMAGE_MANIFEST_GRACE_MS) {
						manifestCandidates.push(entry.filePath);
						continue;
					}

					orphanCandidates.push(entry.filePath);
					purgeable.push({ filePath: entry.filePath, size: entry.size });
				}

				if (!options.dryRun && purgeable.length > 0) {
					const deleted = await this.deletePurgeableFiles(purgeable, signal);
					deletedCount = deleted.deletedCount;
					freedBytes = deleted.freedBytes;
				}

				return {
					scannedCount: scannedFiles.length,
					deletedCount,
					freedBytes,
					manifestCandidates,
					orphanCandidates,
				};
			},
			{ errorMessage: "Failed to purge orphaned image files" },
		);
	}

	/** Prefixes of age-eligible `.cache/` files — exactly the ids the classification below consults. */
	private collectCacheImageIdPrefixes(
		scannedFiles: Array<{ filePath: string; mtimeMs: number }>,
		now: number,
		minAgeMs: number,
		signal?: AbortSignal,
	): Set<string> {
		const prefixes = new Set<string>();
		for (const entry of scannedFiles) {
			throwIfAborted(signal);
			if (now - entry.mtimeMs < minAgeMs || !normalizePath(entry.filePath).includes("/.cache/")) continue;

			const imageIdPrefix = getRegisteredImageIdFromCacheKey(basename(entry.filePath));
			if (imageIdPrefix) prefixes.add(imageIdPrefix);
		}

		return prefixes;
	}

	private async deletePurgeableFiles(
		purgeable: Array<{ filePath: string; size: number }>,
		signal?: AbortSignal,
	): Promise<{ deletedCount: number; freedBytes: number }> {
		const removedSizes = await mapConcurrent(
			purgeable,
			systemResourcesService.getIoConcurrency(),
			async (entry) => {
				if (!(await deleteFile(entry.filePath))) return null;
				forgetImageVariant(basename(entry.filePath));
				return entry.size;
			},
			signal,
		);

		let deletedCount = 0;
		let freedBytes = 0;
		for (const size of removedSizes) {
			if (size === null) continue;
			deletedCount++;
			freedBytes += size;
		}

		return { deletedCount, freedBytes };
	}

	private shouldPurgeFile(
		filePath: string,
		mtimeMs: number,
		scope: { now: number; minAgeMs: number; localPaths: Set<string>; existingImageIds: Set<string> },
	): boolean {
		const { now, minAgeMs, localPaths, existingImageIds } = scope;
		const normalizedPath = normalizePath(filePath);
		const ageMs = now - mtimeMs;

		if (normalizedPath.includes("/.tmp/") || normalizedPath.endsWith(".tmp")) {
			return ageMs >= minAgeMs;
		}

		if (normalizedPath.includes("/.cache/")) {
			const imageIdPrefix = getRegisteredImageIdFromCacheKey(basename(filePath));

			// Fresh cache entries may belong to an image registered a moment later —
			// age-gate them like everything else instead of trusting the DB snapshot.
			return Boolean(imageIdPrefix && !existingImageIds.has(imageIdPrefix)) && ageMs >= minAgeMs;
		}

		return !localPaths.has(normalizedPath) && ageMs >= minAgeMs;
	}

	async findOutdatedImageIds(signal?: AbortSignal): Promise<string[]> {
		return await runSafely(
			this,
			"findOutdatedImageIds",
			async () => {
				throwIfAborted(signal);

				return await imageRepository.findOutdatedImageIds(serverConfig.images.currentOptimizationVersion);
			},
			{ errorMessage: "cannot list outdated images" },
		);
	}

	async optimizeImageById(imageId: string, signal?: AbortSignal): Promise<ImageOptimizationOutcome> {
		return await runSafely(
			this,
			"optimizeImageById",
			async () => {
				throwIfAborted(signal);
				const currentVersion = serverConfig.images.currentOptimizationVersion;
				const image = await imageRepository.findImageOptimizationCandidate(imageId, currentVersion);
				if (!image) return "skipped" as const;

				const outcome = await this.reoptimizeImage(image, currentVersion, signal);
				this.gc.tick();

				return outcome;
			},
			{ logContext: { imageId } },
		);
	}

	private async reoptimizeImage(
		image: NonNullable<Awaited<ReturnType<typeof imageRepository.findImageOptimizationCandidate>>>,
		currentVersion: number,
		signal?: AbortSignal,
	): Promise<"kept" | "missing" | "reoptimized"> {
		const stats = await getFileStats(image.localPath);
		if (!stats) {
			await imageRepository.markImageOptimizationVersion(image.id, currentVersion);

			return "missing";
		}

		const variant = resolveOptimizationVariant(image.width, image.height);
		const { data, info } = await optimizeImageWithInfo(image.localPath, variant, signal);

		if (info.size >= stats.size) {
			await imageRepository.markImageOptimizationVersion(image.id, currentVersion);

			return "kept";
		}

		try {
			await writeFileAtomic(image.localPath, data);
			// The source changed in place under the same path — drop its version
			// stamp or the optimized-variant cache keeps serving pre-optimization bytes.
			sourceVersionCache.invalidate(image.localPath);
		} catch (error) {
			throw new DomainError("internal", `Cannot write optimized image: ${image.localPath}`, { cause: error, code: "image.write_failed" });
		}

		await imageRepository.markImageOptimizationVersion(image.id, currentVersion, {
			width: info.width,
			height: info.height,
			fileSize: info.size,
		});

		return "reoptimized";
	}
}

function resolveOptimizationVariant(width: number | null, height: number | null): SharpImageOptions {
	const variants = serverConfig.images.variants;
	const aspect = width && height ? width / height : 0;
	if (aspect === 0 || (aspect >= 0.95 && aspect <= 1.05)) {
		return {
			width: variants.backdrop.width,
			height: null,
			quality: variants.backdrop.quality,
			// no effort — resolved at encode time from measured CPU capacity
			fit: "inside",
			withoutEnlargement: true,
		};
	}

	return aspect > 1 ? variants.backdrop : variants.poster;
}

export const imageMaintenanceService = new ImageMaintenanceService();
