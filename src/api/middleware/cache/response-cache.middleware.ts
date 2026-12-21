import { Elysia } from "elysia";

import { buildJsonResponse, jsonEtag } from "@/api/utils/etag.utils";
import { mergeVary, unwrapRouteResponse } from "@/api/utils/http-response.utils";
import {
	type CachedResponseBody,
	getCachedResponseBody,
	RESPONSE_BODY_CACHE_MAX_BYTES,
	responseBodyCacheTtlMs,
	setCachedResponseBody,
} from "@/utils/cache/response-body.cache";
import { requestIdentityKey } from "@/utils/http/http.utils";
import { isRecord } from "@/utils/types/type.utils";

import { serializedBodyCache } from "./serialized-body.cache";

export interface CacheOptions {
	/** Seconds the server keeps the body. A public or immutable response also lets the client reuse it that long. */
	maxAge: number;
	private?: boolean | undefined;
	immutable?: boolean | undefined;
}

/**
 * Route-options helper for the standard response-cache + in-flight-dedup pair.
 * Use as `...cached({ maxAge: 60, private: true })` so routes opt in once.
 */
export function cached(options: CacheOptions) {
	return { cache: options, deduplicate: {} };
}

/**
 * Builds the Cache-Control header for a route's cache options. A private body changes under the client
 * (a list toggle, an admin edit) and no write can reach a copy the client holds, only the server's
 * own body cache. So the client keeps it but revalidates by ETag before every reuse.
 */
export function cacheControlFor(options: CacheOptions): string {
	if (options.private && !options.immutable) return "private, no-cache";

	return `${options.private ? "private" : "public"}, max-age=${options.maxAge}${options.immutable ? ", immutable" : ""}`;
}

function varyFor(options: CacheOptions): "Accept-Encoding, Cookie" | "Accept-Encoding" {
	// Private responses key off the session cookie — without Vary two profiles in
	// one browser would share the cached copy.
	return options.private ? "Accept-Encoding, Cookie" : "Accept-Encoding";
}

/**
 * Reads the resolved active profile id off the macro context. The auth
 * middleware derives `profile` globally, so this is present on guarded routes;
 * unguarded routes fall back to the `x-profile-id` header (or an empty segment).
 */
function resolveProfileId(context: object): string | undefined {
	if (!("profile" in context)) return undefined;

	const profile: unknown = context.profile;
	if (typeof profile !== "object" || profile === null || !("id" in profile)) return undefined;

	const id: unknown = profile.id;

	return typeof id === "string" ? id : undefined;
}

/** One key per request: a cache miss used to build the same key again after the handler. */
const cacheKeys = new WeakMap<Request, { key: string; profileId: string | undefined }>();

function cacheKeyFor(request: Request, resolvedProfileId?: string): string {
	const cachedKey = cacheKeys.get(request);
	if (cachedKey && cachedKey.profileId === resolvedProfileId) return cachedKey.key;

	// Machine keys are a distinct credential — without the segment two API keys
	// of different accounts would share the same cached private body.
	const key = requestIdentityKey(request, { profileId: resolvedProfileId });
	cacheKeys.set(request, { key, profileId: resolvedProfileId });

	return key;
}

/**
 * Materializes a cached JSON body into a Response through the shared JSON
 * response builder, memoizing the compressed variant on the cache entry so
 * repeat hits skip both serialization and compression.
 */
function responseFromBody(request: Request, entry: CachedResponseBody, cacheControl: string, vary: string): Response | Promise<Response> {
	entry.prebuiltResponses ??= new Map();
	return buildJsonResponse({
		body: entry.body,
		bodyByteLength: entry.bodyByteLength,
		etag: entry.etag,
		cacheControl,
		vary,
		acceptEncoding: request.headers.get("accept-encoding") ?? "",
		ifNoneMatch: request.headers.get("if-none-match"),
		encoded: entry.encoded,
		prebuiltResponses: entry.prebuiltResponses,
	});
}

/**
 * Response Cache Middleware.
 * Adds Cache-Control, ETag and 304 Not Modified support.
 *
 * Usage:
 *   .get("/movies", handler, { cache: { maxAge: 60 } })
 *
 * Opt-in per route. On a hit the handler is skipped entirely and the cached
 * body is served (no response-schema validation, no re-serialization). Write
 * paths invalidate via invalidateResponseBodies(). Skips binary/streaming
 * Response returns to avoid false 304s.
 */
export const responseCacheMiddleware = new Elysia({ name: "ResponseCache" })
	.macro({
		cache: (options: CacheOptions) => {
			// Route options are fixed at registration — build the header strings once.
			const cacheControl = cacheControlFor(options);
			const vary = varyFor(options);

			return {
				beforeHandle(context): Response | Promise<Response> | undefined {
					const { request, set } = context;
					// HEAD shares the GET representation: a warm entry answers it with
					// the same status and headers, and Elysia drops the body on the wire.
					if (request.method !== "GET" && request.method !== "HEAD") return undefined;

					// A handler that builds its own Response must see the fields the
					// cached representation varies on before it runs.
					set.headers.vary = mergeVary(set.headers.vary, vary);

					// A session that resolved to no user (revoked/expired) must never be
					// served a cached private body — read through to the auth-guarded
					// handler, which rejects it. A public cache holds no per-user body,
					// and an anonymous request is its normal reader.
					if (options.private && "user" in context && context.user === null) return undefined;

					// Standard HTTP revalidation request: read through to the handler
					// (the fresh body may still yield a 304 via its freshly computed ETag).
					if (request.headers.get("cache-control")?.includes("no-cache")) return undefined;

					const entry = getCachedResponseBody(cacheKeyFor(request, resolveProfileId(context)));
					if (!entry) return undefined;

					// responseFromBody sets Cache-Control, Vary and ETag on the Response itself.
					return responseFromBody(request, entry, cacheControl, mergeVary(set.headers.vary, vary));
				},
				afterHandle(context): Response | Promise<Response> | undefined {
					const { set, request } = context;
					const { status, body: responseBody } = unwrapRouteResponse(context.responseValue, set);
					if (status !== 200) return undefined;

					if (request.method !== "GET" && request.method !== "HEAD") return undefined;

					const varyValue = mergeVary(set.headers.vary, vary);
					set.headers["Cache-Control"] = cacheControl;
					set.headers.vary = varyValue;

					if (responseBody instanceof Response) return undefined;

					const body = typeof responseBody === "string" ? responseBody : JSON.stringify(responseBody);
					if (isRecord(responseBody)) {
						serializedBodyCache.set(responseBody, body);
					}

					// The ETag is hashed from the string here, once; the cache then keeps
					// only the UTF-8 bytes, so the string (16-bit in JSC whenever a title
					// holds a character above U+00FF) is free to be collected.
					const etag = jsonEtag(body);
					set.headers.ETag = etag;

					// A UTF-8 string never encodes shorter than its UTF-16 code unit
					// count, so one already over the cap in code units is certainly
					// over it in bytes: skip the exact count and let buildJsonResponse
					// measure only if it has to compress. Otherwise encode once and
					// read the exact size off the bytes the cache keeps anyway: a
					// multi-byte body found over the cap pays that one encode instead
					// of the count it would have done, and an oversized body is
					// served but never stored.
					if (body.length > RESPONSE_BODY_CACHE_MAX_BYTES) {
						return buildJsonResponse({
							body,
							etag,
							cacheControl,
							vary: varyValue,
							acceptEncoding: request.headers.get("accept-encoding") ?? "",
							ifNoneMatch: request.headers.get("if-none-match"),
						});
					}

					const bytes = Buffer.from(body, "utf8");
					if (bytes.byteLength > RESPONSE_BODY_CACHE_MAX_BYTES) {
						return buildJsonResponse({
							body: bytes,
							bodyByteLength: bytes.byteLength,
							etag,
							cacheControl,
							vary: varyValue,
							acceptEncoding: request.headers.get("accept-encoding") ?? "",
							ifNoneMatch: request.headers.get("if-none-match"),
						});
					}

					const entry: CachedResponseBody = {
						etag,
						body: bytes,
						bodyByteLength: bytes.byteLength,
						expiresAt: Date.now() + responseBodyCacheTtlMs(options.maxAge),
						encoded: new Map(),
					};

					setCachedResponseBody(cacheKeyFor(request, resolveProfileId(context)), entry);

					return responseFromBody(request, entry, cacheControl, varyValue);
				},
			};
		},
	})
	.as("global");
