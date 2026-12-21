import { join } from "node:path";

import type { Image, ImageConfiguration, MetadataImageOption } from "@reelvault/sdk/common";

import { MemoryCache } from "@/utils/cache/memory.cache";
import { createHash } from "@/utils/crypto/crypto.utils";
import { normalizeCase, normalizeLower } from "@/utils/types/type.utils";

/** Artwork slots the catalog stores; the SDK image DTO still lists only poster/backdrop. */
export type CatalogImageType = "poster" | "backdrop" | "logo";

/** Internal image row: the SDK core plus its administrator configuration (stable key, server path, optimization bookkeeping) carried flat. */
export type LocalImage = Image & Omit<ImageConfiguration, "id">;

export const CATALOG_IMAGE_TYPES: readonly CatalogImageType[] = ["poster", "backdrop", "logo"];

export type CatalogImageOption = Omit<MetadataImageOption, "type"> & { type: CatalogImageType };

export function normalizeComponent(value: string): string {
	return normalizeCase(value, "NFKC");
}

// Native Buffer hex codec — faster than a manual TextEncoder/byte-array/join loop.
export function encodeComponent(value: string): string {
	return Buffer.from(normalizeComponent(value), "utf8").toString("hex");
}

function decodeComponent(hex: string): string {
	try {
		return Buffer.from(hex, "hex").toString("utf8");
	} catch {
		return hex;
	}
}

const IMAGE_COMPONENT_HEX = encodeComponent("image");

export function createImageStableKey({
	ownerStableKey,
	imageType,
	sourceHash,
}: {
	ownerStableKey: string;
	imageType: string;
	sourceHash: string;
}): string {
	return ["v1", "local", IMAGE_COMPONENT_HEX, encodeComponent(`${ownerStableKey}:${imageType}:${sourceHash}`)].join(":");
}

// Ordered by specificity: "avatar" must match before "profile" (people portraits).
const IMAGE_TYPE_FOLDER_MAP: ReadonlyArray<readonly [readonly string[], string]> = [
	[["poster"], "posters"],
	[["backdrop", "background", "fanart"], "backdrops"],
	[["avatar"], "profiles"],
	[["person", "profile", "actor"], "people"],
	[["library"], "libraries"],
];

function getSubfolderForImageType(imageType?: string): string {
	if (!imageType) return "others";

	const lower = normalizeLower(imageType);
	for (const [keywords, folder] of IMAGE_TYPE_FOLDER_MAP) {
		if (keywords.some((kw) => lower.includes(kw))) return folder;
	}

	return "others";
}

// Hashing the same stableKey repeatedly (retries, refreshes) is wasted work —
// memoize the pure stableKey→path mapping.
const storagePathCache = new MemoryCache<string>({ ttlMs: -1, maxSize: 2000, name: "image-storage-path" });

export function createImageStoragePath({
	root,
	stableKey,
	imageType,
}: {
	root: string;
	stableKey: string;
	imageType?: string | undefined;
}): string {
	const cacheKey = `${root}|${imageType ?? ""}|${stableKey}`;
	const cached = storagePathCache.get(cacheKey);
	if (cached) return cached;

	let resolvedType = imageType;
	if (!resolvedType && stableKey.includes(":")) {
		const parts = stableKey.split(":");
		if (parts.length >= 4 && parts[3]) {
			const decoded = decodeComponent(parts[3]);
			const segments = decoded.split(":");
			if (segments.length >= 2 && segments[1]) {
				resolvedType = segments[1];
			}
		}
	}

	const subfolder = getSubfolderForImageType(resolvedType);
	const fileKey = createHash("sha256").update(stableKey).digest("hex");
	const path = join(root, subfolder, `${fileKey}.webp`);

	storagePathCache.set(cacheKey, path);

	return path;
}

/**
 * Stable sort by provider score, best first. `Array.prototype.sort` is stable,
 * so equal or missing scores preserve the provider's own ordering.
 */
export function rankImageOptions<T extends { score?: number | undefined }>(options: readonly T[]): T[] {
	return [...options].toSorted((left, right) => (right.score ?? Number.NEGATIVE_INFINITY) - (left.score ?? Number.NEGATIVE_INFINITY));
}

/** The path the server serves locally stored images under; profile avatars and library icons embed it. */
export const LOCAL_IMAGE_URL_PREFIX = "/v1/images/";

/** The image id a local image URL names, or undefined for an external URL. */
export function imageIdFromLocalUrl(url: string | null | undefined): string | undefined {
	if (url === null || url === undefined || !url.startsWith(LOCAL_IMAGE_URL_PREFIX)) return undefined;

	return url.slice(LOCAL_IMAGE_URL_PREFIX.length);
}
