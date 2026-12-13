import { splitCommaList, trimAndFilter, unique } from "@/utils/array/array.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { responseCacheKey } from "@/utils/cache/response-body.cache";
import { DomainError } from "@/utils/errors/domain.errors";

export function escapeRegex(value: string): string {
	return value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

/** Bounded cache for URL origin parsing — avoids repeated `new URL()` on every request. */
const parsedUrlCache = new MemoryCache<URL>({ ttlMs: -1, maxSize: 128, name: "parsed-url" });

export function parseOriginUrl(origin: string): URL | undefined {
	const cached = parsedUrlCache.get(origin);
	if (cached !== null) return cached;

	try {
		const url = new URL(origin);
		parsedUrlCache.set(origin, url);

		return url;
	} catch {
		return undefined;
	}
}

/**
 * The query parameters of a request URL. An absolute URL reuses the cached parse; a host-less
 * HTTP/1.0 request arrives in origin form (no scheme or host to parse), so its query is read directly.
 */
export function getSearchParams(url: string): URLSearchParams {
	const parsed = parseOriginUrl(url);
	if (parsed) return parsed.searchParams;

	const queryStart = url.indexOf("?");

	return new URLSearchParams(queryStart === -1 ? "" : url.slice(queryStart + 1));
}

/**
 * Shared URL / HTTP utilities used across middleware and integrations.
 */

/** Extract the numeric status from Elysia's `set.status`, defaulting to `fallback`. */
export function getResponseStatus(set: { status?: number | string }, fallback = 200): number {
	return typeof set.status === "number" ? set.status : fallback;
}

/** RFC 9110 weak comparison ignores the `W/` prefix on either validator. */
function stripWeakPrefix(validator: string): string {
	return validator.startsWith("W/") ? validator.slice(2) : validator;
}

/**
 * RFC 9110 If-None-Match evaluation: a comma-separated list of validators
 * matches when any candidate equals the ETag under weak comparison, so a weak
 * validator matches its strong form in both directions.
 */
export function matchesIfNoneMatch(ifNoneMatch: string | null | undefined, etag: string): boolean {
	if (!ifNoneMatch) return false;

	const header = ifNoneMatch.trim();
	const target = stripWeakPrefix(etag);

	// Fast path: a single validator needs no split.
	if (!header.includes(",") && header !== "*") return stripWeakPrefix(header) === target;

	return header.split(",").some((candidate) => {
		const value = candidate.trim();

		// RFC 9110: `*` matches any existing representation.
		return value === "*" || stripWeakPrefix(value) === target;
	});
}

/**
 * Extracts the pathname from a full URL string without constructing a URL
 * object — avoids allocations on the hot request path.
 *
 * @example
 * getPathname("http://localhost:3000/v1/health?foo=bar") // "/v1/health"
 */
export function getPathname(url: string): string {
	return normalizeDotSegments(slicePathname(url));
}

/** The raw pathname of a URL: no query string, no dot-segment normalization. */
function slicePathname(url: string): string {
	// A host-less HTTP/1.0 request arrives in origin form (`/v1/health`): the path is the URL itself.
	if (url.startsWith("/") && !url.startsWith("//")) {
		const end = url.indexOf("?");

		return end === -1 ? url : url.slice(0, end);
	}

	const start = url.indexOf("/", 8);
	if (start === -1) return "/";

	const end = url.indexOf("?", start);

	return end === -1 ? url.slice(start) : url.slice(start, end);
}

/**
 * Normalized pathname for one live request. Auth, rate limiting, security
 * headers and the access log all ask for it; caching per Request avoids
 * re-slicing and re-normalizing the same URL in each middleware.
 */
const normalizedPathnameCache = new WeakMap<Request, string>();

export function getNormalizedPathname(request: Request): string {
	const cached = normalizedPathnameCache.get(request);
	if (cached !== undefined) return cached;

	const pathname = getPathname(request.url);
	normalizedPathnameCache.set(request, pathname);

	return pathname;
}

/**
 * The raw pathname of a request URL: no query string and no dot-segment
 * normalization. The static file server resolves its own segments and refuses
 * the ones that climb out of the web root, so it must see the path as sent.
 */
export function getRequestPathname(url: string): string {
	return slicePathname(url);
}

/**
 * Collapses `.`/`..` segments (percent-encoded included). Elysia resolves these
 * before route matching, so classification and exemptions must see the same
 * path the router will.
 */
function normalizeDotSegments(pathname: string): string {
	if (!pathname.includes(".")) return pathname;

	// Without "%" no segment can decode to a dot segment, and without "/."
	// (or a leading ".") no literal dot segment exists, so the slow path
	// below would push every segment and rebuild the identical string.
	if (!(pathname.includes("%") || pathname.includes("/.") || pathname.startsWith("."))) return pathname;

	const segments: string[] = [];
	for (const segment of pathname.split("/")) {
		let decoded = segment;
		try {
			decoded = decodeURIComponent(segment);
		} catch {
			// Malformed escape: keep the raw segment, which matches no dot rule.
		}

		if (decoded === ".") continue;
		if (decoded === "..") {
			segments.pop();
			continue;
		}

		segments.push(segment);
	}

	return segments.join("/") || "/";
}

/**
 * Extracts pathname + query string from a full URL string without constructing
 * a URL object — avoids allocations on the hot request path.
 *
 * @example
 * pathWithQuery("http://localhost:3000/v1/health?foo=bar") // "/v1/health?foo=bar"
 */
export function pathWithQuery(url: string): string {
	// A host-less HTTP/1.0 request arrives in origin form: it already is the path with its query.
	if (url.startsWith("/") && !url.startsWith("//")) return url;

	const start = url.indexOf("/", url.indexOf("//") + 2);

	return start === -1 ? url : url.slice(start);
}

/**
 * Normalizes a raw origin/URL string (with or without scheme) to a `URL`,
 * defaulting to `http:` when no scheme is given.
 *
 * @throws {Error} When the resulting URL uses an unsupported protocol.
 */
export function normalizeHttpUrl(value: string): URL {
	const url = new URL(value.includes("://") ? value : `http://${value}`);
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new DomainError("validation", `URL must use HTTP or HTTPS, got: ${url.protocol}`, { code: "http.invalid_protocol" });
	}

	return url;
}

/**
 * Parses a comma-separated list or array of origins/patterns into a clean array.
 */
export function parseAllowedOrigins(value?: string | string[]): string[] {
	if (!value) return [];

	const origins = Array.isArray(value) ? trimAndFilter(value) : splitCommaList(value);

	return unique(origins);
}

/** Credential segments every request-key builder composes (dedup, response cache). */
interface RequestCredentials {
	authorization: string;
	cookie: string;
	/** Raw `x-profile-id` header; the resolved session profile is a separate input. */
	headerProfileId: string;
	apiKey: string;
}

const credentialsCache = new WeakMap<Request, RequestCredentials>();

/** Reads the credential headers request keys are scoped by; missing headers become empty segments. */
function readRequestCredentials(request: Request): RequestCredentials {
	const cached = credentialsCache.get(request);
	if (cached) return cached;

	const credentials: RequestCredentials = {
		authorization: request.headers.get("authorization") ?? "",
		cookie: request.headers.get("cookie") ?? "",
		headerProfileId: request.headers.get("x-profile-id") ?? "",
		apiKey: request.headers.get("x-api-key") ?? "",
	};
	credentialsCache.set(request, credentials);

	return credentials;
}

interface IdentityKeyCache {
	/** The effective profile id the cached keys were built with. */
	profileId: string;
	plain?: string | undefined;
	withMethod?: string | undefined;
}

/** Dedup, response-cache and ETag paths ask for the same key several times per request. */
const identityKeyCache = new WeakMap<Request, IdentityKeyCache>();

/**
 * One identity-scoped request key for the response cache, ETags and request
 * dedup. The resolved profile id wins; without one the raw `x-profile-id`
 * header is used. `includeMethod` separates GET and HEAD for dedup.
 */
export function requestIdentityKey(
	request: Request,
	options: { profileId?: string | undefined; includeMethod?: boolean | undefined } = {},
): string {
	const credentials = readRequestCredentials(request);
	const profileId = options.profileId ?? credentials.headerProfileId;
	let cached = identityKeyCache.get(request);
	if (!cached || cached.profileId !== profileId) {
		cached = { profileId };
		identityKeyCache.set(request, cached);
	}

	const slot = options.includeMethod ? "withMethod" : "plain";
	const existing = cached[slot];
	if (existing !== undefined) return existing;

	// Whichever slot runs first builds and stores the plain key, so the other
	// slot derives from it instead of running the key builder again. A changed
	// profile id replaced the whole entry above, so both slots stay in step.
	if (slot === "withMethod" && cached.plain !== undefined) {
		const result = `${request.method}:${cached.plain}`;
		cached.withMethod = result;

		return result;
	}

	const plain = responseCacheKey({
		pathWithQuery: pathWithQuery(request.url),
		cookie: credentials.cookie,
		profileId,
		auth: credentials.authorization,
		apiKey: credentials.apiKey,
	});
	cached.plain = plain;
	const result = options.includeMethod ? `${request.method}:${plain}` : plain;
	cached[slot] = result;

	return result;
}
