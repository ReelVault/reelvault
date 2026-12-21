import { type SystemResourcesService, systemResourcesService } from "@/config/system-resources.service";
import { createLeadingTrailingCoalescer } from "@/utils/async/coalesce.utils";
import { KIB, MIB } from "@/utils/bytes/bytes.utils";
import { createHash } from "@/utils/crypto/crypto.utils";

import { MemoryCache } from "./memory.cache";

/**
 * Serialized JSON body plus per-encoding compressed variants, reused across requests.
 * The body is stored as UTF-8 bytes, not a JS string: JSC keeps a string 8-bit only
 * while every code unit is <= U+00FF, so one `ł`, em dash or CJK character would
 * double the heap of the whole body (measured 8 MiB ASCII = 8 MiB, +1 CJK = 16 MiB).
 */
export interface CachedResponseBody {
	etag: string;
	body: Uint8Array<ArrayBuffer>;
	/** UTF-8 byte length of `body`, captured at creation so weighing never re-counts it. */
	bodyByteLength: number;
	expiresAt: number;
	encoded: Map<string, Uint8Array<ArrayBuffer>>;
	/**
	 * Prebuilt Responses keyed by Vary value and negotiated encoding, created
	 * lazily by the serving path (see buildJsonResponse) so cache hits clone a
	 * ready Response instead of constructing one. Clones share body bytes.
	 */
	prebuiltResponses?: Map<string, Response>;
}

/** Hard ceiling on a cacheable response body — oversized payloads are still served, just not cached. */
export const RESPONSE_BODY_CACHE_MAX_BYTES = 512 * KIB;
/** Server-side TTL cap regardless of the route's client-facing max-age. */
const RESPONSE_BODY_CACHE_MAX_TTL_MS = 5 * 60_000;
/** TTL of the short-lived aggregation bodies stored by withEtagResponse(). */
export const ETAG_BODY_CACHE_TTL_MS = 10_000;
/**
 * Total byte budget across all cached bodies: RESPONSE_BODY_CACHE_BYTES_PER_GB for each GiB of
 * installed RAM, clamped to [MIN, MAX]. A catalog list page is ~22 KB, so a 30 GB box holds
 * ~2,800 pages — a 512-entry count cap held only ~11 MB and thrashed on wider browse patterns.
 */
const RESPONSE_BODY_CACHE_BYTES_PER_GB = 2 * MIB;
const RESPONSE_BODY_CACHE_MIN_TOTAL_BYTES = 16 * MIB;
const RESPONSE_BODY_CACHE_MAX_TOTAL_BYTES = 128 * MIB;
/**
 * Heap bytes charged per stored byte: the body and each compressed variant are byte
 * arrays, so ~1 byte of heap per byte plus array overhead — 11/10, kept as a ratio
 * so the charge is exact integer arithmetic instead of binary floating point.
 */
const RESPONSE_BODY_HEAP_FACTOR_NUMERATOR = 11;
const RESPONSE_BODY_HEAP_FACTOR_DENOMINATOR = 10;
/**
 * Fixed heap per entry beyond its bytes: the cache-entry and body objects, the
 * byte-array and variants-map wrappers, the etag, and a typical retained key
 * (path+query plus hashed credential segments and profile id, held by the
 * cache map, the entry and the profile index).
 * Measured retention of a 220-byte body is ~790 B with a ~200-char key and
 * ~600 B with a 16-char key — ~360 B of structures plus ~1 B per key character.
 * `weigh` receives only the value, so the key's own length cannot be charged
 * without changing `MemoryCache`'s weigh signature for every cache; this fixed
 * allowance covers the structures plus a typical key instead of under-weighing
 * tiny entries several-fold.
 */
const RESPONSE_BODY_ENTRY_OVERHEAD_BYTES = 512;
/** Entry-count safety net for many small bodies; the byte budget is the real limit. */
const RESPONSE_BODY_CACHE_MAX_ENTRIES = 8192;

/** How often expired bodies are swept out; a sweep runs from a write, so no timer is needed. */
const RESPONSE_BODY_CACHE_SWEEP_MS = 60_000;

/** NUL never appears in URLs or HTTP headers, so it is safe as a key segment separator. */
const KEY_SEGMENT_SEPARATOR = "\u0000";

/** The n-th `\u0000`-separated segment of a cache key, without splitting the rest. */
function keySegment(key: string, index: number): string | undefined {
	let start = 0;
	for (let i = 0; i < index; i++) {
		const next = key.indexOf(KEY_SEGMENT_SEPARATOR, start);
		if (next === -1) return undefined;
		start = next + 1;
	}
	const end = key.indexOf(KEY_SEGMENT_SEPARATOR, start);

	return end === -1 ? key.slice(start) : key.slice(start, end);
}

/**
 * profileId → cached keys. invalidateProfileResponseBodies() runs on EVERY
 * progress/watchlist write (each stream heartbeat), so invalidation must be a
 * Set lookup, not a full cache scan. Route-level (`cache` macro) and
 * withEtagResponse() bodies share the key format and this index.
 */
const profileKeyIndex = new Map<string, Set<string>>();

function removeFromProfileIndex(key: string): void {
	const profileId = keySegment(key, 2);
	if (!profileId) return;

	const keys = profileKeyIndex.get(profileId);
	if (!keys) return;

	keys.delete(key);
	if (keys.size === 0) profileKeyIndex.delete(profileId);
}

export function weighResponseBody(entry: CachedResponseBody): number {
	let encodedBytes = 0;
	for (const variant of entry.encoded.values()) encodedBytes += variant.byteLength;

	return (
		RESPONSE_BODY_ENTRY_OVERHEAD_BYTES +
		Math.ceil(((entry.bodyByteLength + encodedBytes) * RESPONSE_BODY_HEAP_FACTOR_NUMERATOR) / RESPONSE_BODY_HEAP_FACTOR_DENOMINATOR)
	);
}

export function responseBodyCacheBudget(resources: Pick<SystemResourcesService, "getRamScaled">): number {
	return resources.getRamScaled(RESPONSE_BODY_CACHE_BYTES_PER_GB, RESPONSE_BODY_CACHE_MIN_TOTAL_BYTES, RESPONSE_BODY_CACHE_MAX_TOTAL_BYTES);
}

export interface ResponseBodyCacheOptions {
	readonly resources?: Pick<SystemResourcesService, "getRamScaled">;
	readonly maxWeight?: number;
	/** Registry name; a test instance needs its own so destroying it cannot unregister the singleton. */
	readonly name?: string;
}

/** Body cache with injectable sizing, so eviction is testable without a large host. */
export function createResponseBodyCache(options: ResponseBodyCacheOptions = {}): MemoryCache<CachedResponseBody> {
	return new MemoryCache<CachedResponseBody>({
		// Each route keeps its own max-age: the expiry is stored per entry, and the sweep drops expired bodies that are never read again.
		expiresAt: (entry) => entry.expiresAt,
		sweepIntervalMs: RESPONSE_BODY_CACHE_SWEEP_MS,
		maxSize: RESPONSE_BODY_CACHE_MAX_ENTRIES,
		maxWeight: options.maxWeight ?? responseBodyCacheBudget(options.resources ?? systemResourcesService),
		weigh: weighResponseBody,
		name: options.name ?? "api.responseBody",
		// Keep the per-profile index honest across LRU evictions.
		onEvict: (key) => {
			removeFromProfileIndex(key);
		},
	});
}

/**
 * Cross-request body cache shared by the response-cache middleware (route-level
 * `cache` macro) and withEtagResponse() aggregations. Serving a repeat request
 * skips the handler, response validation and serialization entirely; the
 * response-cache middleware also memoizes compression per encoding. The TTL
 * follows the route's declared client max-age (bounded by
 * RESPONSE_BODY_CACHE_MAX_TTL_MS) or ETAG_BODY_CACHE_TTL_MS for etag bodies.
 * Write paths invalidate through invalidateResponseBodies()/
 * invalidateProfileResponseBodies().
 */
const responseBodyCache = createResponseBodyCache();

/** SHA-256 hex of a credential segment; empty stays empty so anonymous keys keep their shape. */
function hashCredentialSegment(value: string): string {
	if (!value) return "";

	return createHash("sha256").update(value).digest("hex");
}

/**
 * Path+query+identity key. The cookie (session), resolved profile id and
 * `x-api-key` make the key per-identity, so per-user payloads never leak
 * between sessions, profiles or machine API keys, and per-profile writes can
 * invalidate precisely. Credential segments are stored only as SHA-256 hex —
 * the raw cookie, Authorization header and API key never become cache or
 * dedup map keys. The profile id stays the third segment — the profile
 * index parses it by position.
 */
export function responseCacheKey(parts: {
	pathWithQuery: string;
	cookie: string;
	profileId: string;
	auth: string;
	apiKey: string;
}): string {
	return `${parts.pathWithQuery}${KEY_SEGMENT_SEPARATOR}${hashCredentialSegment(parts.cookie)}${KEY_SEGMENT_SEPARATOR}${parts.profileId}${KEY_SEGMENT_SEPARATOR}${hashCredentialSegment(parts.auth)}${KEY_SEGMENT_SEPARATOR}${hashCredentialSegment(parts.apiKey)}`;
}

export function responseBodyCacheTtlMs(maxAgeSeconds: number): number {
	return Math.min(maxAgeSeconds * 1000, RESPONSE_BODY_CACHE_MAX_TTL_MS);
}

/** Live (unexpired) body for a route-level or withEtagResponse() cache key. */
export function getCachedResponseBody(key: string): CachedResponseBody | undefined {
	return responseBodyCache.get(key) ?? undefined;
}

export function setCachedResponseBody(key: string, entry: CachedResponseBody): void {
	responseBodyCache.set(key, entry);

	const profileId = keySegment(key, 2);
	if (!profileId) return;

	const keys = profileKeyIndex.get(profileId);
	if (keys) keys.add(key);
	else profileKeyIndex.set(profileId, new Set([key]));
}

/**
 * Caches an uncompressed aggregation body unless it exceeds
 * RESPONSE_BODY_CACHE_MAX_BYTES, returning the stored bytes so the caller can
 * serve them without encoding the same body a second time. Undefined when the
 * body was not stored (oversized): the caller then serves the string as before.
 */
export function setEtagResponseBody(key: string, body: string, etag: string): Uint8Array<ArrayBuffer> | undefined {
	// UTF-8 bytes are never fewer than the string's code units, so this pre-check
	// skips the encode for bodies that cannot fit anyway.
	if (body.length > RESPONSE_BODY_CACHE_MAX_BYTES) return undefined;

	const bytes = Buffer.from(body, "utf8");
	if (bytes.byteLength > RESPONSE_BODY_CACHE_MAX_BYTES) return undefined;

	setCachedResponseBody(key, {
		etag,
		body: bytes,
		bodyByteLength: bytes.byteLength,
		expiresAt: Date.now() + ETAG_BODY_CACHE_TTL_MS,
		encoded: new Map(),
	});

	return bytes;
}

let invalidationEpoch = 0;

/**
 * Advances on every flush of shared list bodies. Data that list bodies embed but that is
 * cached on its own (collection poster previews) records the epoch it was read under and
 * treats an older one as a miss, so the write that flushed the bodies also drops it.
 * Profile-scoped writes leave it unchanged: no shared list embeds profile state.
 */
export function responseBodyEpoch(): number {
	return invalidationEpoch;
}

/** Flushes the response body cache after any write that can stale arbitrary cached GETs. */
export function invalidateResponseBodies(): void {
	invalidationEpoch++;
	responseBodyCache.clear();
	profileKeyIndex.clear();
}

/**
 * Cached catalog list routes that embed a title, its people/companies/genres or its library's stats —
 * everything a scan, an ingest or a metadata refresh can make stale.
 */
export const CATALOG_LIST_PATH_PREFIXES = [
	"/v1/metadata",
	"/v1/libraries",
	"/v1/people",
	"/v1/companies",
	"/v1/genres",
	"/v1/keywords",
	"/v1/collections",
	// Cached per-profile reads that embed titles, episodes or media files.
	"/v1/me/playback-suggestions",
] as const;

/**
 * Drops cached bodies whose request path matches one of `pathPrefixes`
 * (e.g. `/v1/metadata`). Used by writes that only stale a known set of list
 * endpoints — a full flush per ingested file would thrash every cache.
 * `onEvict` keeps the profile/etag indexes in sync.
 */
export function invalidateResponseBodiesForPathPrefixes(pathPrefixes: readonly string[]): void {
	if (pathPrefixes.length === 0) return;

	// Segment 0 holds no separator, so a prefix containing one can never match it. Dropping
	// such prefixes makes `key.startsWith(prefix)` exactly the old segment test: for a
	// separator-free prefix, matching past segment 0 would need the separator itself.
	const prefixes = pathPrefixes.filter((prefix) => !prefix.includes(KEY_SEGMENT_SEPARATOR));
	if (prefixes.length === 0) return;

	// A flush that matched nothing did not stale any preview — no need to drop them all.
	if (responseBodyCache.deleteWhere((key) => prefixes.some((prefix) => key.startsWith(prefix))) > 0) invalidationEpoch++;
}

/** Longest a background write waits to flush the catalog lists after another flush; see `invalidateCatalogListsInBackground`. */
const CATALOG_LIST_FLUSH_WINDOW_MS = 2_000;

const flushCatalogListsBurst = createLeadingTrailingCoalescer<readonly string[]>((prefixSets) => {
	for (const prefixes of prefixSets) invalidateResponseBodiesForPathPrefixes(prefixes);
}, CATALOG_LIST_FLUSH_WINDOW_MS);

/**
 * For writes that arrive in bursts from background workers (one per scanned file, one per refreshed
 * title). The first flushes at once; the rest of a burst flush together at most every
 * `CATALOG_LIST_FLUSH_WINDOW_MS`, so a scan of thousands of files does not empty the cache, and force
 * the heavy list and aggregate reads to run again, after every file. A write a user waits on flushes
 * with `invalidateResponseBodiesForPathPrefixes` directly.
 */
export function invalidateCatalogListsInBackground(): void {
	flushCatalogListsBurst(CATALOG_LIST_PATH_PREFIXES);
}

/**
 * Drops cached bodies scoped to one profile without flushing the whole cache:
 * route-level and withEtagResponse() keys both index by profile id, so this is
 * an O(1) lookup per write.
 */
export function invalidateProfileResponseBodies(profileId: string): void {
	for (const key of profileKeyIndex.get(profileId) ?? []) {
		responseBodyCache.delete(key);
	}
	profileKeyIndex.delete(profileId);
}

/** Bodies a progress heartbeat can change; a plain browse page must survive it. */
const PROGRESS_RESPONSE_PATH_PREFIXES: readonly string[] = [
	"/v1/me/continue-watching",
	"/v1/me/playback-progress",
	"/v1/me/playback-suggestions",
	"/v1/playback-sessions/view/",
	"/v1/metadata/",
];

/** Include names that embed the active profile's watch state and change on a progress heartbeat. */
const PROGRESS_RESPONSE_INCLUDES: ReadonlySet<string> = new Set(["state", "progress"]);

/** Whether a cached key's request query asks for an include that carries profile watch state. */
function hasProgressInclude(key: string): boolean {
	const queryStart = key.indexOf("?");
	if (queryStart === -1) return false;
	const keyEnd = key.indexOf(KEY_SEGMENT_SEPARATOR, queryStart);
	const query = key.slice(queryStart + 1, keyEnd === -1 ? key.length : keyEnd);
	if (!query.includes("include")) return false;

	for (const value of new URLSearchParams(query).getAll("include")) {
		for (const name of value.split(",")) {
			if (PROGRESS_RESPONSE_INCLUDES.has(name.trim())) return true;
		}
	}

	return false;
}

/**
 * Drops only the profile's progress-bearing bodies after a non-terminal
 * heartbeat: the progress routes and any cached read whose `include` asks for
 * `state` or `progress`. The old full profile flush evicted every browse/search
 * body for the same profile on every 10 s heartbeat.
 */
export function invalidateProgressResponseBodies(profileId: string): void {
	const keys = profileKeyIndex.get(profileId);
	if (!keys) return;

	// The progress prefixes hold no separator, so testing the key itself is the segment test.
	for (const key of keys) {
		if (PROGRESS_RESPONSE_PATH_PREFIXES.some((prefix) => key.startsWith(prefix)) || hasProgressInclude(key)) responseBodyCache.delete(key);
	}
}
