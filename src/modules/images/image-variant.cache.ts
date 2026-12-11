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

/** Strong validator derived from the content-addressed variant key, stable across restarts. */
export function imageVariantEtag(variantKey: string): string {
	return `"${createHash("sha256").update(variantKey).digest("hex").slice(0, 32)}"`;
}

/** 12 MiB per GiB: 24 MiB at 2 GiB, 96 MiB at 8 GiB and above. */
export function imageVariantCacheBudget(resources: Pick<SystemResourcesService, "getRamScaled">): number {
	return resources.getRamScaled(12 * MIB, 24 * MIB, 96 * MIB);
}

/** Injectable so a test can bound the byte budget without touching host RAM. */
export function createImageVariantCache(options: { resources?: Pick<SystemResourcesService, "getRamScaled">; maxWeight?: number } = {}) {
	return new MemoryCache<CachedImageVariant>({
		ttlMs: VARIANT_CACHE_TTL_MS,
		maxSize: VARIANT_CACHE_MAX_ENTRIES,
		maxWeight: options.maxWeight ?? imageVariantCacheBudget(options.resources ?? systemResourcesService),
		weigh: (entry) => entry.byteLength,
		name: "images.binaryVariant",
	});
}

const variants = createImageVariantCache();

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
	const prefix = `${imageId}_`;
	for (const key of variants.keys()) {
		if (key.startsWith(prefix)) variants.delete(key);
	}
}
