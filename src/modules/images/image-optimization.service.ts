import { basename, join } from "node:path";

import { IMAGE_SUPPORTED_WIDTHS, type ImageQuery } from "@reelvault/sdk/common";
import type { file as bunFile } from "bun";

import { serverConfig } from "@/config/server/server.config";
import { optimizeImage } from "@/integrations/sharp/sharp.actions";
import type { SharpImageOptions } from "@/integrations/sharp/sharp.types";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { detachCatching } from "@/utils/async/promise.utils";
import { createInFlightCache } from "@/utils/cache/memory.cache";
import { errorMessage } from "@/utils/errors/domain.errors";
import { createDirectory } from "@/utils/filesystem/directory.utils";
import { boundedFileExists, fileStatSignature, getFileStats, writeFileAtomic } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import { imageCacheEviction } from "./cache/image-cache.eviction";
import { parseImageRequest } from "./cache/image-request.parser";
import {
	buildDerivedVariantCacheKey,
	buildImageCacheKey,
	getOptimizedImageCacheDir,
	selectParentVariantWidth,
} from "./image-cache-key.utils";
import { getCachedImageVariant, rememberImageVariant } from "./image-variant.cache";
import { OPTIMIZED_IMAGE_CONTENT_TYPE } from "./optimized-image.utils";

const CONTENT_TYPE = OPTIMIZED_IMAGE_CONTENT_TYPE;

export interface OptimizedImage {
	file: ReturnType<typeof bunFile> | Blob;
	contentType: typeof CONTENT_TYPE;
	options: SharpImageOptions;
	/** Strong validator of the immutable variant, when it is served from disk. */
	etag?: string | undefined;
	lastModifiedMs?: number | undefined;
}

class ImageOptimizationService {
	readonly serviceName = "ImageOptimizationService";
	readonly logger = createLogger("ImageOptimizationService");

	// Coalesces concurrent identical optimizations: while one variant is being
	// computed, every other request for the same cache path awaits its promise.
	private readonly inflight = createInFlightCache<OptimizedImage>();

	async getOptimizedImage(sourcePath: string, request: ImageQuery, imageId?: string, signal?: AbortSignal): Promise<OptimizedImage> {
		throwIfAborted(signal);
		const options = parseImageRequest(request, serverConfig.images);
		const cacheDir = getOptimizedImageCacheDir();
		// Stated fresh on every request (never a cached stamp), so a source
		// rewritten in place changes the variant key immediately.
		const stats = await getFileStats(sourcePath);
		const sourceVersion = (stats ? fileStatSignature(stats) : "0").replaceAll(":", "-");
		const cacheKey = buildImageCacheKey(imageId, sourcePath, options, sourceVersion);
		const cachePath = join(cacheDir, cacheKey);

		// One in-flight entry covers the whole miss: the disk probe, the sharp
		// encode and the descriptor stat. Concurrent first requests for the same
		// variant join it instead of each probing and encoding the source.
		return await this.inflight.getOrRun(cacheKey, async () => {
			const cached = getCachedImageVariant(cacheKey);
			if (cached)
				return { file: cached.file, contentType: CONTENT_TYPE, options, etag: cached.etag, lastModifiedMs: cached.lastModifiedMs };

			if (await boundedFileExists(cachePath)) {
				const variant = rememberImageVariant(cacheKey, cachePath, CONTENT_TYPE);

				return { file: variant.file, contentType: CONTENT_TYPE, options, etag: variant.etag, lastModifiedMs: variant.lastModifiedMs };
			}

			// A miss with a larger plain variant already cached derives from it
			// instead of decoding the original again. Derivation is a second
			// lossy pass, so the bytes differ from a from-original encode while
			// the dimensions stay identical.
			const parent = await this.findParentVariant({ cacheDir, cacheKey, imageId, sourcePath, options, sourceVersion });
			if (parent) {
				const derivedCached = getCachedImageVariant(parent.childCacheKey);
				if (derivedCached)
					return {
						file: derivedCached.file,
						contentType: CONTENT_TYPE,
						options,
						etag: derivedCached.etag,
						lastModifiedMs: derivedCached.lastModifiedMs,
					};

				const derivedPath = join(cacheDir, parent.childCacheKey);
				if (await boundedFileExists(derivedPath)) {
					const variant = rememberImageVariant(parent.childCacheKey, derivedPath, CONTENT_TYPE);

					return { file: variant.file, contentType: CONTENT_TYPE, options, etag: variant.etag, lastModifiedMs: variant.lastModifiedMs };
				}

				return await this.optimizeAndCache(cacheDir, derivedPath, parent.path, options);
			}

			return await this.optimizeAndCache(cacheDir, cachePath, sourcePath, options);
		});
	}

	/**
	 * The smallest plain cached variant that still covers the requested width,
	 * or null when none does. Candidates share the requested height, quality
	 * and source version, so a stale or differently-shaped variant never
	 * becomes a parent; derived (`_from…`) files are never parents, which
	 * keeps every derivation one generation from an original encode.
	 */
	private async findParentVariant(request: {
		cacheDir: string;
		cacheKey: string;
		imageId: string | undefined;
		sourcePath: string;
		options: SharpImageOptions;
		sourceVersion: string;
	}): Promise<{ path: string; childCacheKey: string } | null> {
		const availableWidths: number[] = [];
		for (const width of IMAGE_SUPPORTED_WIDTHS) {
			if (width <= request.options.width) continue;

			const candidateKey = buildImageCacheKey(
				request.imageId,
				request.sourcePath,
				{
					width,
					height: request.options.height,
					quality: request.options.quality,
				},
				request.sourceVersion,
			);
			if (await boundedFileExists(join(request.cacheDir, candidateKey))) {
				availableWidths.push(width);
				// Ascending widths: the first existing width is the smallest
				// covering one, so nothing wider can change the selection.
				break;
			}
		}

		const parentWidth = selectParentVariantWidth(request.options.width, availableWidths);
		if (parentWidth === null) return null;

		const parentKey = buildImageCacheKey(
			request.imageId,
			request.sourcePath,
			{
				width: parentWidth,
				height: request.options.height,
				quality: request.options.quality,
			},
			request.sourceVersion,
		);

		return { path: join(request.cacheDir, parentKey), childCacheKey: buildDerivedVariantCacheKey(request.cacheKey, parentWidth) };
	}

	private async optimizeAndCache(
		cacheDir: string,
		cachePath: string,
		sourcePath: string,
		options: SharpImageOptions,
	): Promise<OptimizedImage> {
		// Shared by every concurrent caller for the variant, so the encode runs
		// without one request's signal: one disconnect must not fail the variant
		// for the others. The sharp semaphore bounds an encode whose callers
		// have all gone away, and its result still lands in the disk cache.
		const optimized = await optimizeImage(sourcePath, options, undefined, true);
		try {
			// awaits: sequential — the cache directory exists before the optimized image is written
			await createDirectory(cacheDir);
			await writeFileAtomic(cachePath, optimized);

			imageCacheEviction.recordWrite(cacheDir, basename(cachePath));
			// Fire-and-forget must not become an unhandled rejection on fs errors.
			detachCatching(imageCacheEviction.evictIfDue(cacheDir));

			const variant = rememberImageVariant(basename(cachePath), cachePath, CONTENT_TYPE);

			return { file: variant.file, contentType: CONTENT_TYPE, options, etag: variant.etag, lastModifiedMs: variant.lastModifiedMs };
		} catch (error) {
			// Serving from memory keeps the image working, but a persistent cache
			// write failure means every request re-runs the optimizer — say so.
			this.logger.warn("Image cache write failed — serving optimized bytes from memory", { cachePath, error: errorMessage(error) });
			const blobData = new ArrayBuffer(optimized.byteLength);
			new Uint8Array(blobData).set(optimized);

			return {
				file: new Blob([blobData], { type: CONTENT_TYPE }),
				contentType: CONTENT_TYPE,
				options,
			};
		}
	}
}

export const imageOptimizationService = new ImageOptimizationService();
