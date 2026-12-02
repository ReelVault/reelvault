import { Elysia } from "elysia";
import { MAX_REQUEST_BODY_BYTES, PROFILE_AVATAR_UPLOAD_MAX_SIZE, SUBTITLE_UPLOAD_MAX_SIZE } from "@/config/server/server.constants";
import { MIB } from "@/utils/bytes.utils";
import { DomainError } from "@/utils/domain.errors";
import { getNormalizedPathname } from "@/utils/http.utils";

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
	{ method: "POST", path: /^\/v1\/admin\/database\/backups\/upload\/?$/, limitBytes: MAX_REQUEST_BODY_BYTES },
	{ method: "POST", path: /^\/v1\/admin\/plugins\/validate\/?$/, limitBytes: MAX_REQUEST_BODY_BYTES },
	{ method: "POST", path: /^\/v1\/admin\/plugins\/install-upload\/?$/, limitBytes: MAX_REQUEST_BODY_BYTES },
	{ method: "POST", path: /^\/v1\/subtitles\/upload\/?$/, limitBytes: SUBTITLE_UPLOAD_MAX_SIZE },
	{ method: "POST", path: /^\/v1\/metadata\/[^/]+\/images\/upload\/?$/, limitBytes: MAX_REQUEST_BODY_BYTES },
	{ method: "POST", path: /^\/v1\/libraries\/[^/]+\/image\/?$/, limitBytes: MAX_REQUEST_BODY_BYTES },
	{ method: "POST", path: /^\/v1\/profiles\/[^/]+\/avatar\/?$/, limitBytes: PROFILE_AVATAR_UPLOAD_MAX_SIZE },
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
 * Refuses an oversized declared body before Elysia parses it. Only the
 * `Content-Length` header is read: a request without one (chunked transfer)
 * falls through to Bun's `maxRequestBodySize` backstop, and the gate never
 * buffers or inspects the body.
 */
export const requestBodyLimitMiddleware = new Elysia({ name: "RequestBodyLimit" }).onRequest(({ request }) => {
	const declaredLength = request.headers.get("content-length");
	if (declaredLength === null || !CONTENT_LENGTH_PATTERN.test(declaredLength)) return;

	const limitBytes = requestBodyLimitFor(request.method, getNormalizedPathname(request));
	const receivedBytes = Number(declaredLength);
	if (Number.isSafeInteger(receivedBytes) && receivedBytes <= limitBytes) return;

	throw new DomainError("payload_too_large", `Request body of ${declaredLength} bytes exceeds the ${limitBytes}-byte limit`, {
		code: "validation.payload_too_large",
		params: Number.isSafeInteger(receivedBytes) ? { limitBytes, receivedBytes } : { limitBytes },
	});
});
