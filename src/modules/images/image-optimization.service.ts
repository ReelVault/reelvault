import { basename, join } from "node:path";
import type { ImageQuery } from "@reelvault/sdk/common";
import type { file as bunFile } from "bun";
import { serverConfig } from "@/config/server/server.config";
import { optimizeImage } from "@/integrations/sharp/sharp.actions";
import type { SharpImageOptions } from "@/integrations/sharp/sharp.types";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { detachCatching } from "@/utils/async/promise.utils";
import { createInFlightCache } from "@/utils/cache/memory.cache";
import { errorMessage } from "@/utils/errors/domain.errors";
import { createDirectory } from "@/utils/filesystem/directory.utils";
import { boundedFileExists, writeFileAtomic } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { imageCacheEviction } from "./cache/image-cache.eviction";
import { parseImageRequest } from "./cache/image-request.parser";
import { sourceVersionCache } from "./cache/source-version.cache";
import { buildImageCacheKey, getOptimizedImageCacheDir } from "./image-cache-key.utils";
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
		const options = parseImageRequest(request, serverConfig.images);
		const cacheDir = getOptimizedImageCacheDir();
		const sourceVersion = (await sourceVersionCache.read(sourcePath)).replaceAll(":", "-");
		const cacheKey = buildImageCacheKey(imageId, sourcePath, options, sourceVersion);
		const cachePath = join(cacheDir, cacheKey);

		// One in-flight entry covers the whole miss: the disk probe, the sharp
		// encode and the descriptor stat. Concurrent first requests for the same
		// variant join it instead of each probing and encoding the source.
		return await this.inflight.getOrRun(cacheKey, async () => {
			const cached = getCachedImageVariant(cacheKey);
			if (cached)
				return { file: cached.file, contentType: CONTENT_TYPE, options, etag: cached.etag, lastModifiedMs: cached.lastModifiedMs };

			if (!(await boundedFileExists(cachePath))) {
				return await this.optimizeAndCache(cacheDir, cachePath, sourcePath, options, signal);
			}

			const variant = rememberImageVariant(cacheKey, cachePath, CONTENT_TYPE);

			return { file: variant.file, contentType: CONTENT_TYPE, options, etag: variant.etag, lastModifiedMs: variant.lastModifiedMs };
		});
	}

	private async optimizeAndCache(
		cacheDir: string,
		cachePath: string,
		sourcePath: string,
		options: SharpImageOptions,
		signal?: AbortSignal,
	): Promise<OptimizedImage> {
		// Abandoned requests (client disconnect) must not consume sharp capacity.
		throwIfAborted(signal);
		const optimized = await optimizeImage(sourcePath, options, signal, true);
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
