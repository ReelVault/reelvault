import { Elysia } from "elysia";

import { serializedBodyCache } from "@/api/middleware/cache/serialized-body.cache";
import { headersFromRecord, mergeVary, unwrapRouteResponse } from "@/api/utils/http-response.utils";
import { serverConfig } from "@/config/server/server.config";
import { compressBuffer, FAST_GZIP_MAX_BYTES, negotiateEncodings } from "@/utils/http/compression.utils";
import { isRecord, normalizeLower } from "@/utils/types/type.utils";

interface TypePatterns {
	exact: Set<string>;
	prefixes: string[];
}

/** Wildcard prefixes are sliced once here instead of on every match. */
function compileTypePatterns(patterns: string[]): TypePatterns {
	const exact = new Set<string>();
	const prefixes: string[] = [];
	for (const pattern of patterns.map((candidate) => normalizeLower(candidate))) {
		if (pattern.endsWith("/*")) prefixes.push(pattern.slice(0, -2));
		else exact.add(pattern);
	}

	return { exact, prefixes };
}

const compressibleTypes = compileTypePatterns(serverConfig.compression.types);
const excludedTypes = compileTypePatterns(serverConfig.compression.excludeTypes);

function matchesAnyType(mimeType: string, patterns: TypePatterns): boolean {
	if (patterns.exact.has(mimeType)) return true;
	for (const prefix of patterns.prefixes) {
		if (mimeType.startsWith(prefix)) return true;
	}

	return false;
}

function shouldCompress(contentType: string): boolean {
	const separator = contentType.indexOf(";");
	const mimeType = normalizeLower(separator === -1 ? contentType : contentType.slice(0, separator));
	if (matchesAnyType(mimeType, excludedTypes)) return false;

	return matchesAnyType(mimeType, compressibleTypes);
}

type ResponseBody =
	| { kind: "text"; text: string; defaultContentType: string }
	| { kind: "bytes"; bytes: Buffer; byteLength: number; defaultContentType: string };

/**
 * The shape a route response carries and the content type it gets when the
 * route did not set one. Text bodies stay strings until compression is
 * certain, so size/type skips never pay for the UTF-8 copy or a byte count:
 * a text body's code-unit count bounds its UTF-8 length from below.
 * Undefined for values that are not a JSON body (streams, primitives, null).
 * A top-level array is a JSON body like a record: it serializes the same way
 * and the serialized-body cache keys it as an object too.
 */
function responseBody(responseValue: unknown): ResponseBody | undefined {
	if (typeof responseValue === "string") {
		return { kind: "text", text: responseValue, defaultContentType: "text/plain; charset=utf-8" };
	}

	if (responseValue instanceof Uint8Array) {
		const bytes = Buffer.from(responseValue.buffer, responseValue.byteOffset, responseValue.byteLength);

		return { kind: "bytes", bytes, byteLength: bytes.byteLength, defaultContentType: "application/octet-stream" };
	}

	if (responseValue instanceof ArrayBuffer) {
		const bytes = Buffer.from(responseValue);

		return { kind: "bytes", bytes, byteLength: bytes.byteLength, defaultContentType: "application/octet-stream" };
	}

	if (!isRecord(responseValue) && !Array.isArray(responseValue)) return undefined;

	const serialized = serializedBodyCache.get(responseValue) ?? JSON.stringify(responseValue);

	return { kind: "text", text: serialized, defaultContentType: "application/json; charset=utf-8" };
}

/**
 * A lower bound on the UTF-8 byte length: every UTF-16 code unit encodes to at
 * least one byte (a surrogate pair is two units and four bytes, a lone one is
 * replaced by a three-byte U+FFFD). At or above the size gate this proves the
 * body passes without walking it; below it the exact count decides.
 */
function byteLengthLowerBound(body: ResponseBody): number {
	return body.kind === "text" ? body.text.length : body.byteLength;
}

/** The exact UTF-8 length, walking a text body at most once. */
function exactByteLength(body: ResponseBody): number {
	return body.kind === "text" ? Buffer.byteLength(body.text) : body.byteLength;
}

/** The bytes to compress: text bodies are encoded only now, when compression is certain. */
function bodyBytes(body: ResponseBody): Buffer {
	if (body.kind === "bytes") return body.bytes;

	return Buffer.from(body.text);
}

interface CompressionCandidate {
	bytes: Buffer;
	contentType: string;
	encoding: NonNullable<ReturnType<typeof negotiateEncodings>["fast"]>;
	status: number;
	set: { headers: Record<string, unknown> };
}

/**
 * Compresses a body that passed every bail check. Only this path is async:
 * the mapResponse handler stays synchronous and sync-returns `undefined` on
 * every bail path, because Elysia mishandles a sync handler resolving to
 * `undefined` (empty body, null content type).
 */
async function compressedResponse(candidate: CompressionCandidate): Promise<Response> {
	const { bytes, contentType, encoding, set, status } = candidate;
	const compressed = await compressBuffer(bytes, encoding);

	set.headers["content-encoding"] = encoding;
	set.headers["content-length"] = String(compressed.byteLength);
	set.headers["content-type"] = contentType;
	set.headers.vary = mergeVary(set.headers.vary, "Accept-Encoding");

	return new Response(compressed, {
		status,
		headers: headersFromRecord(set.headers),
	});
}

/**
 * Sets Vary: Accept-Encoding on an identity response when the body is a
 * compression candidate that is provably at/above the size gate without
 * serializing it. Only text and byte bodies qualify: a record body's size is
 * known only by stringifying it, and an identity response is serialized
 * downstream anyway, so it is left unadvertised instead of paying twice.
 */
function advertiseIdentityVary(rawBody: unknown, setContentType: unknown, set: { headers: Record<string, unknown> }): void {
	if (!(typeof rawBody === "string" || rawBody instanceof Uint8Array || rawBody instanceof ArrayBuffer)) return;

	const body = responseBody(rawBody);
	if (!body) return;

	// The code-unit count lower-bounds the UTF-8 length: below the gate only the
	// exact count decides, exactly as in the compression branch. The walk is
	// bounded because it only runs when the lower bound is already under it.
	const minSize = serverConfig.compression.minSizeBytes;
	if (byteLengthLowerBound(body) < minSize && exactByteLength(body) < minSize) return;

	const contentType = typeof setContentType === "string" && setContentType ? setContentType : body.defaultContentType;
	if (!shouldCompress(contentType)) return;

	set.headers.vary = mergeVary(set.headers.vary, "Accept-Encoding");
}

/**
 * The 406 answer: the client refused identity and offered no coding the server
 * can produce. Vary is still advertised, since a client that accepts identity
 * gets the normal response.
 */
function notAcceptableResponse(set: { headers: Record<string, unknown> }): Response {
	const vary = mergeVary(set.headers.vary, "Accept-Encoding");

	return new Response(null, { status: 406, headers: headersFromRecord({ ...set.headers, vary }) });
}

/**
 * Response Compression Middleware.
 * Compresses responses with the best negotiated encoding (zstd, br, gzip, deflate).
 *
 * Skips responses that are:
 * - Already compressed (Content-Encoding set)
 * - Binary types (image/*, video/*, audio/*, application/octet-stream)
 * - Below minimum size threshold (1KB)
 */
export const compressionMiddleware = new Elysia({ name: "Compression" })
	.mapResponse(({ request, responseValue, set }): Response | Promise<Response> | undefined => {
		if (!serverConfig.compression.enabled) return undefined;

		// Cheap guards first: every image, HLS segment/playlist and pre-serialized
		// cached JSON response is already a Response or Blob (or already encoded),
		// so skip the Accept-Encoding parse entirely for them. A Blob would
		// otherwise be stringified to "{}" below and discarded under minSize.
		if (set.headers["content-encoding"] || responseValue instanceof Response || responseValue instanceof Blob) return undefined;

		// No offer at all: RFC 9110 §12.5.3 makes every coding acceptable, so
		// identity is a safe answer, but the representation still depends on the
		// header. Inspecting (and serializing) the body just to advertise that is
		// not worth it, so this stays as cheap as before.
		const acceptEncoding = request.headers.get("accept-encoding");
		if (!acceptEncoding) return undefined;
		// Both size classes are negotiated in one memoized parse; the body size
		// below only picks between the two precomputed choices.
		const encodings = negotiateEncodings(acceptEncoding);

		const setContentType = set.headers["content-type"];
		const { status, body: rawBody } = unwrapRouteResponse(responseValue, set);
		if (rawBody instanceof Response) return undefined;

		// The offer has no usable coding: the body stays identity, but the
		// representation still depends on Accept-Encoding, so advertise it when
		// that costs nothing (see advertiseIdentityVary).
		if (!(encodings.fast || encodings.large)) {
			// RFC 9110 §12.5.3: identity is the fallback unless the header refuses
			// it. A body-less status carries no representation to negotiate.
			if (!encodings.identity && status !== 204 && status !== 304) return notAcceptableResponse(set);

			advertiseIdentityVary(rawBody, setContentType, set);

			return undefined;
		}

		const body = responseBody(rawBody);
		if (!body) return undefined;

		// The code-unit count is a lower bound on the UTF-8 length: at or above
		// minSize it passes for sure, below it only the exact (bounded) count
		// decides. A text body that passes is encoded exactly once below.
		const minSize = serverConfig.compression.minSizeBytes;
		if (byteLengthLowerBound(body) < minSize && exactByteLength(body) < minSize) return undefined;

		const contentType = typeof setContentType === "string" && setContentType ? setContentType : body.defaultContentType;
		if (!shouldCompress(contentType)) return undefined;

		// The size class needs the exact UTF-8 length, and the compressor needs
		// the bytes anyway: encode once and read the length off the result.
		// Small bodies prefer gzip's sync path even when the browser also offers brotli.
		const bytes = bodyBytes(body);
		const encoding = bytes.byteLength <= FAST_GZIP_MAX_BYTES ? encodings.fast : encodings.large;
		if (!encoding) return undefined;

		return compressedResponse({ bytes, contentType, encoding, set, status });
	})
	.as("global");
