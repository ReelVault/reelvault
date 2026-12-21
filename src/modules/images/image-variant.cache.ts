import { file as bunFile } from "bun";

import { MINUTE } from "@/config/server/server.constants";
import { type SystemResourcesService, systemResourcesService } from "@/config/system-resources.service";
import { MIB } from "@/utils/bytes/bytes.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { createHash } from "@/utils/crypto/crypto.utils";

/**
 * Response descriptors for immutable image variants. The variants themselves
 * live on disk (keyed by image id, requested options and source version); this
 * cache keeps the already-statted BunFile and its strong validator so a repeat
 * request neither re-stats the file nor rebuilds a response body. Entries are
 * bounded by bytes, because the disk cache can hold far more than we want in RAM.
 */
const VARIANT_CACHE_MAX_ENTRIES = 512;
const VARIANT_CACHE_TTL_MS = 30 * MINUTE;

export interface CachedImageVariant {
	file: ReturnType<typeof bunFile>;
	contentType: string;
	etag: string;
	lastModifiedMs: number;
	byteLength: number;
}

/**
 * Image id (the variant-key segment before the first `_`, as parsed by
 * getRegisteredImageIdFromCacheKey) → that image's cached variant keys.
 * MemoryCache reports every entry leaving the singleton (LRU, TTL, delete,
 * clear) through onEvict, which deindexes it; re-setting a key leaves its
 * index slot untouched, which is still correct.
 */
const variantKeysByImageId = new Map<string, Set<string>>();

function variantImageId(variantKey: string): string | undefined {
	const separator = variantKey.indexOf("_");

	return separator === -1 ? undefined : variantKey.slice(0, separator);
}

function indexVariantKey(variantKey: string): void {
	const imageId = variantImageId(variantKey);
	if (imageId === undefined) return;

	const keys = variantKeysByImageId.get(imageId);
	if (keys) keys.add(variantKey);
	else variantKeysByImageId.set(imageId, new Set([variantKey]));
}

function deindexVariantKey(variantKey: string): void {
	const imageId = variantImageId(variantKey);
	if (imageId === undefined) return;

	const keys = variantKeysByImageId.get(imageId);
	if (!keys) return;

	keys.delete(variantKey);
	if (keys.size === 0) variantKeysByImageId.delete(imageId);
}

/** Strong validator derived from the content-addressed variant key, stable across restarts. */
export function imageVariantEtag(variantKey: string): string {
	return `"${createHash("sha256").update(variantKey).digest("hex").slice(0, 32)}"`;
}

/** 12 MiB per GiB: 24 MiB at 2 GiB, 96 MiB at 8 GiB and above. */
export function imageVariantCacheBudget(resources: Pick<SystemResourcesService, "getRamScaled">): number {
	return resources.getRamScaled(12 * MIB, 24 * MIB, 96 * MIB);
}

/** Injectable so a test can bound the byte budget without touching host RAM. */
export function createImageVariantCache(
	options: {
		resources?: Pick<SystemResourcesService, "getRamScaled">;
		maxWeight?: number;
		onEvict?: ((key: string, value: CachedImageVariant) => void) | undefined;
	} = {},
) {
	return new MemoryCache<CachedImageVariant>({
		ttlMs: VARIANT_CACHE_TTL_MS,
		maxSize: VARIANT_CACHE_MAX_ENTRIES,
		maxWeight: options.maxWeight ?? imageVariantCacheBudget(options.resources ?? systemResourcesService),
		weigh: (entry) => entry.byteLength,
		name: "images.binaryVariant",
		onEvict: options.onEvict,
	});
}

const variants = createImageVariantCache({
	onEvict: (key) => {
		deindexVariantKey(key);
	},
});

/** Builds a descriptor with one stat; only called after the variant is on disk. */
export function rememberImageVariant(variantKey: string, path: string, contentType: string): CachedImageVariant {
	const file = bunFile(path);
	const entry: CachedImageVariant = {
		file,
		contentType,
		etag: imageVariantEtag(variantKey),
		lastModifiedMs: file.lastModified,
		byteLength: file.size,
	};
	variants.set(variantKey, entry);
	// has() is false when storage is bench-disabled, where set dropped the entry.
	if (variants.has(variantKey)) indexVariantKey(variantKey);

	return entry;
}

export function getCachedImageVariant(variantKey: string): CachedImageVariant | undefined {
	return variants.get(variantKey) ?? undefined;
}

/**
 * Drops one descriptor after its cache file is deleted. The variant key is the
 * cache file name; a later request finds no descriptor and rebuilds the variant.
 */
export function forgetImageVariant(variantKey: string): void {
	variants.delete(variantKey);
}

/** Drops every descriptor; a later request re-derives each one from the file on disk. */
export function clearImageVariantCache(): void {
	variants.clear();
}

/** Drops every in-memory descriptor of one image after its row or file is removed. */
export function invalidateImageVariants(imageId: string): void {
	const keys = variantKeysByImageId.get(imageId);
	if (!keys) return;

	// Each delete deindexes its current key through onEvict, which does not skip the rest.
	for (const key of keys) variants.delete(key);
}
