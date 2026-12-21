import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { createHash } from "@/utils/crypto/crypto.utils";

/** Directory holding the optimized copies, under the images root. */
export function getOptimizedImageCacheDir(): string {
	return join(serverConfig.paths.images, ".cache");
}

/** Prefix marking a cache entry generated from a source path with no registered image row. */
const SOURCE_ID_PREFIX = "src";

const WEBP_SUFFIX = /\.webp$/;

/** Builds the optimized-image cache filename shared by the writer and the orphan sweep. */
export function buildImageCacheKey(
	imageId: string | undefined,
	sourcePath: string,
	options: { width: number; height: number | null; quality: number },
	sourceVersion: string,
): string {
	const id = imageId ?? `${SOURCE_ID_PREFIX}_${createHash("sha1").update(sourcePath).digest("hex").slice(0, 16)}`;

	return `${id}_${options.width}_${options.height ?? 0}_${options.quality}_${sourceVersion}.webp`;
}

/**
 * The smallest available variant width that still covers the requested width,
 * or null when every available variant is narrower (the caller then encodes
 * from the original instead of upscaling a variant).
 */
export function selectParentVariantWidth(requestedWidth: number, availableWidths: readonly number[]): number | null {
	let selected: number | null = null;
	for (const width of availableWidths) {
		if (width >= requestedWidth && (selected === null || width < selected)) selected = width;
	}

	return selected;
}

/**
 * Cache key of a variant derived from a larger cached variant: the plain key
 * plus the parent width. Eligibility for derivation fixes height, quality and
 * source version equal to the child's, so the parent width is the only part
 * of the parent identity that varies. The prefixed id segment is unchanged,
 * so the per-image invalidation bucket still covers the derived entry; and
 * because the key is only computed while that exact parent file exists, a
 * deleted or version-stale parent makes the derived entry unreachable.
 */
export function buildDerivedVariantCacheKey(cacheKey: string, parentWidth: number): string {
	return `${cacheKey.replace(WEBP_SUFFIX, "")}_from${parentWidth}.webp`;
}

/** The registered image id encoded in a cache filename, or null for a source-derived entry. */
export function getRegisteredImageIdFromCacheKey(fileName: string): string | null {
	const id = fileName.split("_")[0];
	if (!id || id.startsWith(SOURCE_ID_PREFIX)) return null;

	return id;
}
