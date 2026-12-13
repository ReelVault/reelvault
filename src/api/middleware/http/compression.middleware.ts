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

function shouldCompress(contentType: string, size: number): boolean {
	if (size < serverConfig.compression.minSizeBytes) return false;

	const separator = contentType.indexOf(";");
	const mimeType = normalizeLower(separator === -1 ? contentType : contentType.slice(0, separator));
	if (matchesAnyType(mimeType, excludedTypes)) return false;

	return matchesAnyType(mimeType, compressibleTypes);
}

type ResponseBody =
	| { kind: "text"; text: string; byteLength: number; defaultContentType: string }
	| { kind: "bytes"; bytes: Buffer; byteLength: number; defaultContentType: string };

/**
 * The shape a route response carries, the byte length it serializes to, and
 * the content type it gets when the route did not set one. Text bodies stay
 * strings until compression is certain, so size/type skips never pay for the
 * UTF-8 copy. `byteLength` is the UTF-8 length, identical to the copy's
 * length. Undefined for values that are not a body (streams, records of no
 * known shape).
 */
function responseBody(responseValue: unknown): ResponseBody | undefined {
	if (typeof responseValue === "string") {
		return {
			kind: "text",
			text: responseValue,
			byteLength: Buffer.byteLength(responseValue),
			defaultContentType: "text/plain; charset=utf-8",
		};
	}

	if (responseValue instanceof Uint8Array) {
		const bytes = Buffer.from(responseValue.buffer, responseValue.byteOffset, responseValue.byteLength);

		return { kind: "bytes", bytes, byteLength: bytes.byteLength, defaultContentType: "application/octet-stream" };
	}

	if (responseValue instanceof ArrayBuffer) {
		const bytes = Buffer.from(responseValue);

		return { kind: "bytes", bytes, byteLength: bytes.byteLength, defaultContentType: "application/octet-stream" };
	}

	if (!isRecord(responseValue)) return undefined;

	const serialized = serializedBodyCache.get(responseValue) ?? JSON.stringify(responseValue);

	return {
		kind: "text",
		text: serialized,
		byteLength: Buffer.byteLength(serialized),
		defaultContentType: "application/json; charset=utf-8",
	};
}

/** The bytes to compress: text bodies are encoded only now, when compression is certain. */
function bodyBytes(body: ResponseBody): Buffer {
	if (body.kind === "bytes") return body.bytes;

	return Buffer.from(body.text);
}

interface CompressionCandidate {
	body: ResponseBody;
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
	const { body, contentType, encoding, set, status } = candidate;
	const compressed = await compressBuffer(bodyBytes(body), encoding);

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

		// Both size classes are negotiated in one memoized parse: a client that
		// accepts no encoding bails here, before any body serialization, and the
		// body size below only picks between the two precomputed choices.
		const acceptEncoding = request.headers.get("accept-encoding") ?? "";
		const encodings = negotiateEncodings(acceptEncoding);
		if (!(encodings.fast || encodings.large)) return undefined;

		const setContentType = set.headers["content-type"];
		const { status, body: rawBody } = unwrapRouteResponse(responseValue, set);
		if (rawBody instanceof Response) return undefined;
		const body = responseBody(rawBody);
		if (!body || body.byteLength < serverConfig.compression.minSizeBytes) return undefined;

		const contentType = typeof setContentType === "string" && setContentType ? setContentType : body.defaultContentType;
		if (!shouldCompress(contentType, body.byteLength)) return undefined;

		// Small bodies prefer gzip's sync path even when the browser also offers brotli.
		const encoding = body.byteLength <= FAST_GZIP_MAX_BYTES ? encodings.fast : encodings.large;
		if (!encoding) return undefined;

		return compressedResponse({ body, contentType, encoding, set, status });
	})
	.as("global");
