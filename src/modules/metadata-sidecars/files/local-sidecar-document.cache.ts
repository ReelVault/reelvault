import { type SystemResourcesService, systemResourcesService } from "@/config/system-resources.service";
import type { CanonicalSidecarDocument } from "@/modules/metadata-sidecars/sidecar.types";
import { MIB } from "@/utils/bytes/bytes.utils";
import { estimateJsonHeapBytes } from "@/utils/cache/memory-cache/heap-weight.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { fileVersionSignature } from "@/utils/filesystem/file.utils";

const DOCUMENT_CACHE_TTL_MS = 60_000;
const DOCUMENT_CACHE_MAX_SIZE = 1_024;

/** 4 MiB per GiB: 4 MiB at 1 GiB, 8 MiB at 2 GiB and above — the previous fixed budget. The 4 MiB floor (also the unknown-RAM budget) still holds hundreds of parsed documents, and one season's episodes share only its series and season documents. */
export function sidecarDocumentCacheBudget(resources: Pick<SystemResourcesService, "getRamScaled">): number {
	return resources.getRamScaled(4 * MIB, 4 * MIB, 8 * MIB);
}
// A path cannot contain NUL, so the key can be split without ambiguity when a
// single document is invalidated.
const DOCUMENT_CACHE_KEY_SEPARATOR = "\u0000";

/**
 * Every episode of a season reads the same series and season NFO. The parsed
 * document is keyed by path plus the file's version signature, so a rewritten
 * document cannot be served from the old entry. The cache is deduplicated as
 * well: concurrent episodes that miss the same key share one parse.
 *
 * Kept separate from the reader so the sidecar writer can invalidate it without
 * importing the reader (which imports the sidecar service).
 */
const documentCache = new MemoryCache<CanonicalSidecarDocument | null>({
	ttlMs: DOCUMENT_CACHE_TTL_MS,
	maxSize: DOCUMENT_CACHE_MAX_SIZE,
	maxWeight: sidecarDocumentCacheBudget(systemResourcesService),
	weigh: (document) => (document === null ? 0 : estimateJsonHeapBytes(document)),
	name: "local-sidecar-documents",
});

/** Loads one parsed sidecar document through the signature-keyed cache. */
export async function readCachedSidecarDocument(
	documentPath: string,
	load: () => Promise<CanonicalSidecarDocument | null | undefined>,
): Promise<CanonicalSidecarDocument | undefined> {
	const signature = await fileVersionSignature(documentPath);
	const cacheKey = `${documentPath}${DOCUMENT_CACHE_KEY_SEPARATOR}${signature}`;
	const document = await documentCache.getOrSet(cacheKey, async () => (await load()) ?? null);

	return document ?? undefined;
}

/**
 * Drops the cached documents for one path (every version of it), or every
 * cached document when no path is given.
 */
export function invalidateSidecarDocumentCache(documentPath?: string): void {
	if (documentPath === undefined) {
		documentCache.clear();

		return;
	}

	const prefix = `${documentPath}${DOCUMENT_CACHE_KEY_SEPARATOR}`;
	for (const key of documentCache.keys()) {
		if (key.startsWith(prefix)) documentCache.delete(key);
	}
}
