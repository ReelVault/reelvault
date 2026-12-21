import { Elysia } from "elysia";

import {
	MARKER_IMPORT_MAX_BYTES,
	MAX_REQUEST_BODY_BYTES,
	MULTIPART_FORM_OVERHEAD_BYTES,
	PROFILE_AVATAR_UPLOAD_MAX_SIZE,
	SUBTITLE_UPLOAD_MAX_SIZE,
} from "@/config/server/server.constants";
import { systemSettingsStore } from "@/config/system-settings.store";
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
	/** A live limit read on each request instead of the static `limitBytes`. */
	dynamicLimitBytes?: (() => number) | undefined;
}

function backupUploadLimitBytes(): number {
	// The setting bounds the SQLite file part; multipart framing gets a small fixed allowance.
	return systemSettingsStore.get("system.database.backupUploadMaxBytes") + MULTIPART_FORM_OVERHEAD_BYTES;
}

function metadataImageUploadLimitBytes(): number {
	// The legacy upload buffers the form, so cap it at the image setting instead of the transport ceiling.
	return systemSettingsStore.get("images.maxUploadBytes") + MULTIPART_FORM_OVERHEAD_BYTES;
}

/**
 * The only routes that may exceed the default. Each entry is an exact method and
 * anchored path; a `:param` segment is `[^/]+`. The limit is the same constant
 * the route's own `t.File({ maxSize })` schema uses.
 */
export const REQUEST_BODY_LIMIT_POLICIES: readonly RequestBodyLimitPolicy[] = [
	{
		method: "POST",
		path: /^\/v1\/admin\/database\/backups\/?$/,
		limitBytes: MAX_REQUEST_BODY_BYTES,
		dynamicLimitBytes: backupUploadLimitBytes,
	},
	{
		method: "POST",
		path: /^\/v1\/admin\/database\/backups\/upload\/?$/,
		limitBytes: MAX_REQUEST_BODY_BYTES,
		dynamicLimitBytes: backupUploadLimitBytes,
	},
	{
		method: "POST",
		path: /^\/v1\/admin\/plugins\/uploads\/validate\/?$/,
		limitBytes: MAX_REQUEST_BODY_BYTES + MULTIPART_FORM_OVERHEAD_BYTES,
	},
	{ method: "POST", path: /^\/v1\/admin\/plugins\/uploads\/?$/, limitBytes: MAX_REQUEST_BODY_BYTES + MULTIPART_FORM_OVERHEAD_BYTES },
	{ method: "POST", path: /^\/v1\/subtitles\/?$/, limitBytes: SUBTITLE_UPLOAD_MAX_SIZE + MULTIPART_FORM_OVERHEAD_BYTES },
	{ method: "POST", path: /^\/v1\/subtitles\/upload\/?$/, limitBytes: SUBTITLE_UPLOAD_MAX_SIZE + MULTIPART_FORM_OVERHEAD_BYTES },
	{ method: "POST", path: /^\/v1\/markers\/import\/?$/, limitBytes: MARKER_IMPORT_MAX_BYTES },
	{
		method: "PUT",
		path: /^\/v1\/metadata\/[^/]+\/images\/[^/]+\/?$/,
		limitBytes: MAX_REQUEST_BODY_BYTES + MULTIPART_FORM_OVERHEAD_BYTES,
	},
	{
		method: "POST",
		path: /^\/v1\/metadata\/[^/]+\/images\/upload\/?$/,
		limitBytes: MAX_REQUEST_BODY_BYTES + MULTIPART_FORM_OVERHEAD_BYTES,
		dynamicLimitBytes: metadataImageUploadLimitBytes,
	},
	{ method: "PUT", path: /^\/v1\/libraries\/[^/]+\/image\/?$/, limitBytes: MAX_REQUEST_BODY_BYTES + MULTIPART_FORM_OVERHEAD_BYTES },
	{ method: "PUT", path: /^\/v1\/libraries\/[^/]+\/icon\/?$/, limitBytes: LIBRARY_ICON_MAX_BYTES + MULTIPART_FORM_OVERHEAD_BYTES },
	{
		method: "PUT",
		path: /^\/v1\/me\/profiles\/[^/]+\/avatar\/?$/,
		limitBytes: PROFILE_AVATAR_UPLOAD_MAX_SIZE + MULTIPART_FORM_OVERHEAD_BYTES,
	},
];

/** The body cap for a request: its exact upload policy, or the ordinary-route default. */
export function requestBodyLimitFor(method: string, pathname: string): number {
	for (const policy of REQUEST_BODY_LIMIT_POLICIES) {
		if (policy.method === method && policy.path.test(pathname)) {
			return policy.dynamicLimitBytes ? policy.dynamicLimitBytes() : policy.limitBytes;
		}
	}

	return DEFAULT_REQUEST_BODY_LIMIT_BYTES;
}

const CONTENT_LENGTH_PATTERN = /^\d+$/;

/**
 * Refuses an oversized declared body before Elysia parses it. Only headers are
 * read: the gate never buffers or inspects the body.
 *
 * A body without a declared length cannot be checked against the route cap before
 * Elysia parses it. Chunked bodies (which declare no length) and any body-bearing
 * request without a valid `Content-Length` are refused on every route, uploads
 * included, so the JSON envelope is the only over-limit answer and the taller
 * backup-upload transport ceiling is never exposed to an ungated body. Clients
 * that upload files send a length (fetch sets one for `Blob`/`FormData`).
 */
export const requestBodyLimitMiddleware = new Elysia({ name: "RequestBodyLimit" }).onRequest(({ request }) => {
	const declaredLength = request.headers.get("content-length");
	const limitBytes = requestBodyLimitFor(request.method, getNormalizedPathname(request));
	if (declaredLength === null || !CONTENT_LENGTH_PATTERN.test(declaredLength)) {
		if (isChunked(request)) {
			throw new DomainError("payload_too_large", "A chunked request body is not accepted", {
				code: "validation.payload_length_required",
				params: { limitBytes },
			});
		}
		if (request.body !== null) {
			throw new DomainError("payload_too_large", "A request body requires a valid Content-Length header", {
				code: "validation.payload_length_required",
				params: { limitBytes },
			});
		}

		return;
	}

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
