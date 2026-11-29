import { file as bunFile } from "bun";
import { MINUTE } from "@/config/server/server.constants";
import { MIB } from "@/utils/bytes.utils";
import { createHash } from "@/utils/crypto.utils";
import { MemoryCache } from "@/utils/memory.cache";

/**
 * Response descriptors for immutable image variants. The variants themselves
 * live on disk (keyed by image id, requested options and source version); this
 * cache keeps the already-statted BunFile and its strong validator so a repeat
 * request neither re-stats the file nor rebuilds a response body. Entries are
 * bounded by bytes, because the disk cache can hold far more than we want in RAM.
 */
const VARIANT_CACHE_MAX_BYTES = 96 * MIB;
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

const variants = new MemoryCache<CachedImageVariant>({
	ttlMs: VARIANT_CACHE_TTL_MS,
	maxSize: VARIANT_CACHE_MAX_ENTRIES,
	maxWeight: VARIANT_CACHE_MAX_BYTES,
	weigh: (entry) => entry.byteLength,
	name: "images.binaryVariant",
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

	return entry;
}

export function getCachedImageVariant(variantKey: string): CachedImageVariant | undefined {
	return variants.get(variantKey) ?? undefined;
}

/** Drops every in-memory descriptor of one image after its row or file is removed. */
export function invalidateImageVariants(imageId: string): void {
	const prefix = `${imageId}_`;
	for (const key of variants.keys()) {
		if (key.startsWith(prefix)) variants.delete(key);
	}
}
