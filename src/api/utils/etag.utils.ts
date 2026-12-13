import { hash as bunHash } from "bun";
import { mergeVary, notModifiedResponse } from "@/api/utils/http-response.utils";
import { serverConfig } from "@/config/server/server.config";
import { getCachedResponseBody, setEtagResponseBody } from "@/utils/cache/response-body.cache";
import { compressBuffer, negotiateEncoding } from "@/utils/http/compression.utils";
import { matchesIfNoneMatch, requestIdentityKey } from "@/utils/http/http.utils";

/** Per-profile aggregation responses must be revalidated by the browser on every use. */
const ETAG_CACHE_CONTROL = "private, no-cache";
const ETAG_VARY = "Accept-Encoding, Cookie";

/**
 * ETag for a serialized JSON body. bunHash, same as response-cache — ETags are
 * only revalidation hints for the uncompressed representation, and SHA-256
 * cost 3-5x more.
 */
export function jsonEtag(body: string): string {
	return `"${bunHash(body).toString(16)}"`;
}

export interface JsonResponseOptions {
	/**
	 * The serialized JSON: a string on the miss path, the cached UTF-8 bytes on a hit.
	 * The ETag always comes from hashing the string at insert time (see jsonEtag), so
	 * serving bytes never changes it.
	 */
	body: string | Uint8Array<ArrayBuffer>;
	/** UTF-8 byte length of `body` when the caller already knows it (cache entries), so hits never re-count. */
	bodyByteLength?: number | undefined;
	etag: string;
	cacheControl: string;
	vary: string;
	acceptEncoding: string;
	ifNoneMatch: string | null | undefined;
	/** When provided, compressed variants are memoized here (response-cache hits). */
	encoded?: Map<string, Uint8Array<ArrayBuffer>> | undefined;
	/**
	 * When provided, the base 4-field Headers are memoized here keyed by the
	 * Vary value, so a cache hit clones a prebuilt Headers inside the Response
	 * constructor instead of re-parsing a record on every request. The caller
	 * owns the map per cache entry, so etag and cacheControl are entry
	 * constants — the same contract as `encoded`.
	 */
	prebuiltHeaders?: Map<string, Headers> | undefined;
}

/** The body as a Buffer view for the compressor: encodes a string, wraps bytes without copying. */
function bodyAsBuffer(body: string | Uint8Array<ArrayBuffer>): Buffer<ArrayBuffer> {
	if (typeof body === "string") return Buffer.from(body, "utf8");
	if (body.buffer instanceof ArrayBuffer) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);

	return Buffer.from(body);
}

/**
 * Vary variants per entry are few in practice (the CORS merge adds Origin on
 * requests carrying one: at most two realistic values), so the memo is
 * capped small and cleared wholesale rather than growing without bound on
 * unexpected Vary strings.
 */
const PREBUILT_HEADERS_MAX_VARIANTS = 4;

/**
 * The base headers in the record order the fresh-build path has always used
 * (ETag, Vary, Cache-Control, Content-Type). With a memo the built Headers is
 * kept and handed to each Response constructor, which copies it — the memo
 * object itself is never mutated or exposed, and Content-Encoding is set on
 * the constructed response (appended last, as before).
 */
function resolveHeaders(options: JsonResponseOptions): Headers {
	const memo = options.prebuiltHeaders;
	const memoized = memo?.get(options.vary);
	if (memoized) return memoized;

	const headers = new Headers({
		ETag: options.etag,
		Vary: options.vary,
		"Cache-Control": options.cacheControl,
		"Content-Type": "application/json; charset=utf-8",
	});
	if (memo) {
		if (memo.size >= PREBUILT_HEADERS_MAX_VARIANTS) memo.clear();
		memo.set(options.vary, headers);
	}

	return headers;
}

/**
 * Materializes a JSON body into a Response: a body-less 304 on a matching
 * If-None-Match, otherwise a 200 with negotiated compression. Shared by the
 * response-cache middleware and withEtagResponse() so ETag/304/compression
 * semantics cannot drift between the two paths.
 *
 * The 304, identity and memoized-compression paths never await, so they
 * return the Response synchronously; only an uncached compression goes
 * async. Callers that `await` the result are unaffected.
 */
export function buildJsonResponse(options: JsonResponseOptions): Response | Promise<Response> {
	const headers = resolveHeaders(options);

	if (matchesIfNoneMatch(options.ifNoneMatch, options.etag)) {
		return notModifiedResponse(headers);
	}

	const body = options.body;
	const byteLength = options.bodyByteLength ?? (typeof body === "string" ? Buffer.byteLength(body) : body.byteLength);
	const encoding = negotiateEncoding(options.acceptEncoding, byteLength);
	if (encoding && byteLength >= serverConfig.compression.minSizeBytes) {
		const compressed = options.encoded?.get(encoding);
		if (compressed) {
			const response = new Response(compressed, { status: 200, headers });
			response.headers.set("Content-Encoding", encoding);

			return response;
		}

		return compressBuffer(bodyAsBuffer(body), encoding).then((fresh) => {
			options.encoded?.set(encoding, fresh);
			const response = new Response(fresh, { status: 200, headers });
			response.headers.set("Content-Encoding", encoding);

			return response;
		});
	}

	return new Response(body, { status: 200, headers });
}

/**
 * JSON ETag/304 revalidation for profile-scoped GET responses.
 *
 * Returns a Response (200 JSON on miss, body-less 304 on a matching
 * If-None-Match, skipping serialization). Sets ETag + Vary: Accept-Encoding,
 * Cookie (per-profile correctness) + private no-cache. The payload shape stays
 * TS-checked at the service boundary — Elysia response-schema validation does
 * not apply to pre-serialized Response returns, and the Response return type is
 * required by the composed handler typing of routes with global afterHandle
 * plugins (rate limiting).
 *
 * Compression happens HERE, not in the compression middleware: mapResponse
 * never sees these bodies (the handler returns a Response directly), and
 * returning a replacement Response from mapResponse is ignored when the
 * handler already returned one.
 *
 * Pass `options` for expensive aggregations to serve repeat requests from the
 * shared body cache (keyed per request path and credentials, exactly like the
 * response-cache middleware, so per-profile invalidation is the same O(1)
 * lookup). Cached entries store the UNCOMPRESSED body; the encoding is applied
 * per response — do not memoize compressed variants here: measured 2026-09-21,
 * skipping the per-hit compress lost the zlib threadpool pipelining and cost
 * ~8.5% req/s at c=50 despite winning ~17% at c=10.
 */
export async function withEtagResponse<T>(
	request: Request,
	set: { headers: Record<string, unknown> },
	load: () => Promise<T>,
	options?: { profileId?: string | undefined },
): Promise<Response> {
	const ifNoneMatch = request.headers.get("if-none-match");
	const acceptEncoding = request.headers.get("accept-encoding") ?? "";
	const cacheKey = options ? requestIdentityKey(request, { profileId: options.profileId }) : undefined;

	const respond = (
		body: string | Uint8Array<ArrayBuffer>,
		etag: string,
		bodyByteLength?: number,
		prebuiltHeaders?: Map<string, Headers>,
	): Response | Promise<Response> => {
		const vary = mergeVary(set.headers.vary, ETAG_VARY);
		set.headers.ETag = etag;
		set.headers.vary = vary;
		set.headers["Cache-Control"] = ETAG_CACHE_CONTROL;

		return buildJsonResponse({
			body,
			bodyByteLength,
			etag,
			cacheControl: ETAG_CACHE_CONTROL,
			vary,
			acceptEncoding,
			ifNoneMatch,
			prebuiltHeaders,
		});
	};

	if (cacheKey) {
		const cached = getCachedResponseBody(cacheKey);
		if (cached) {
			cached.prebuiltHeaders ??= new Map();
			return await respond(cached.body, cached.etag, cached.bodyByteLength, cached.prebuiltHeaders);
		}
	}

	// Load lazily: a body-cache hit must not run the aggregation at all.
	const resolved = await load();
	const body = JSON.stringify(resolved);
	const etag = jsonEtag(body);

	if (cacheKey) {
		// Serve the stored bytes: encoding the string again in buildJsonResponse
		// (or in the Response constructor) would encode a compressible miss twice.
		const stored = setEtagResponseBody(cacheKey, body, etag);
		if (stored) return await respond(stored, etag, stored.byteLength);
	}

	return await respond(body, etag);
}
