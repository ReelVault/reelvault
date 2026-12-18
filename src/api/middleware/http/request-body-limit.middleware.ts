import { Elysia } from "elysia";
import { MAX_REQUEST_BODY_BYTES, PROFILE_AVATAR_UPLOAD_MAX_SIZE, SUBTITLE_UPLOAD_MAX_SIZE } from "@/config/server/server.constants";
import { LIBRARY_ICON_MAX_BYTES } from "@/services/libraries/library-icon.utils";
import { MIB } from "@/utils/bytes/bytes.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { getNormalizedPathname } from "@/utils/http/http.utils";

/** Ordinary API routes carry JSON, not files; 2 MiB is well above the largest bulk body the API accepts. */
export const DEFAULT_REQUEST_BODY_LIMIT_BYTES = 2 * MIB;

interface RequestBodyLimitPolicy {
	method: "POST" | "PUT" | "PATCH";
	/** Anchored against the normalized pathname, so a route name is never a substring match. */
	path: RegExp;
	limitBytes: number;
}

/**
 * The only routes that may exceed the default. Each entry is an exact method and
 * anchored path; a `:param` segment is `[^/]+`. The limit is the same constant
 * the route's own `t.File({ maxSize })` schema uses.
 */
export const REQUEST_BODY_LIMIT_POLICIES: readonly RequestBodyLimitPolicy[] = [
	{ method: "POST", path: /^\/v1\/admin\/database\/backups\/?$/, limitBytes: MAX_REQUEST_BODY_BYTES },
	{ method: "POST", path: /^\/v1\/admin\/database\/backups\/upload\/?$/, limitBytes: MAX_REQUEST_BODY_BYTES },
	{ method: "POST", path: /^\/v1\/admin\/plugins\/uploads\/validate\/?$/, limitBytes: MAX_REQUEST_BODY_BYTES },
	{ method: "POST", path: /^\/v1\/admin\/plugins\/uploads\/?$/, limitBytes: MAX_REQUEST_BODY_BYTES },
	{ method: "POST", path: /^\/v1\/subtitles\/?$/, limitBytes: SUBTITLE_UPLOAD_MAX_SIZE },
	{ method: "POST", path: /^\/v1\/subtitles\/upload\/?$/, limitBytes: SUBTITLE_UPLOAD_MAX_SIZE },
	{ method: "PUT", path: /^\/v1\/metadata\/[^/]+\/images\/[^/]+\/?$/, limitBytes: MAX_REQUEST_BODY_BYTES },
	{ method: "POST", path: /^\/v1\/metadata\/[^/]+\/images\/upload\/?$/, limitBytes: MAX_REQUEST_BODY_BYTES },
	{ method: "PUT", path: /^\/v1\/libraries\/[^/]+\/image\/?$/, limitBytes: MAX_REQUEST_BODY_BYTES },
	{ method: "PUT", path: /^\/v1\/libraries\/[^/]+\/icon\/?$/, limitBytes: LIBRARY_ICON_MAX_BYTES },
	{ method: "PUT", path: /^\/v1\/me\/profiles\/[^/]+\/avatar\/?$/, limitBytes: PROFILE_AVATAR_UPLOAD_MAX_SIZE },
];

/** The body cap for a request: its exact upload policy, or the ordinary-route default. */
export function requestBodyLimitFor(method: string, pathname: string): number {
	for (const policy of REQUEST_BODY_LIMIT_POLICIES) {
		if (policy.method === method && policy.path.test(pathname)) return policy.limitBytes;
	}

	return DEFAULT_REQUEST_BODY_LIMIT_BYTES;
}

const CONTENT_LENGTH_PATTERN = /^\d+$/;

/**
 * Refuses an oversized declared body before Elysia parses it. Only headers are
 * read: the gate never buffers or inspects the body. A chunked body declares no
 * length, so on an ordinary route it is refused outright (the proxy or client
 * sends a length for a JSON body); an upload route keeps Bun's
 * `maxRequestBodySize` backstop.
 */
export const requestBodyLimitMiddleware = new Elysia({ name: "RequestBodyLimit" }).onRequest(({ request }) => {
	const declaredLength = request.headers.get("content-length");
	const limitBytes = requestBodyLimitFor(request.method, getNormalizedPathname(request));
	if (declaredLength === null && isChunked(request) && limitBytes === DEFAULT_REQUEST_BODY_LIMIT_BYTES) {
		// Without a declared length the cap cannot be checked before the body is read, so a client could hold the
		// connection and the parser open for minutes with a body that never has to be small.
		throw new DomainError("payload_too_large", "A chunked request body is not accepted on this route", {
			code: "validation.payload_length_required",
			params: { limitBytes },
		});
	}
	if (declaredLength === null || !CONTENT_LENGTH_PATTERN.test(declaredLength)) return;

	const receivedBytes = Number(declaredLength);
	if (Number.isSafeInteger(receivedBytes) && receivedBytes <= limitBytes) return;

	throw new DomainError("payload_too_large", `Request body of ${declaredLength} bytes exceeds the ${limitBytes}-byte limit`, {
		code: "validation.payload_too_large",
		params: Number.isSafeInteger(receivedBytes) ? { limitBytes, receivedBytes } : { limitBytes },
	});
});

function isChunked(request: Request): boolean {
	return request.headers.get("transfer-encoding")?.toLowerCase().includes("chunked") === true;
}
