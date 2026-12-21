import type { ApiErrorResponse, ApiProblemError, ErrorCode } from "@reelvault/sdk/common";
import { TransformDecodeCheckError } from "@sinclair/typebox/value";
import { Elysia } from "elysia";

import { logRequestFailure } from "@/api/middleware/http/request-logger.middleware";
import { applySecurityHeaders, type SecurityHeaderSet } from "@/api/middleware/security/security-headers.utils";
import { problemDetails } from "@/api/utils/problem-details.utils";
import { redactCastLinkPath } from "@/modules/streaming/cast/cast-token.utils";
import { definedParams, DomainError, type DomainErrorCategory } from "@/utils/errors/domain.errors";
import { getNormalizedPathname } from "@/utils/http/http.utils";
import { currentLogContext } from "@/utils/logging/log-context.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { isRecord } from "@/utils/types/type.utils";

const logger = createLogger("DomainErrors");

const statusByCategory: Record<DomainErrorCategory, number> = {
	validation: 400,
	unauthorized: 401,
	forbidden: 403,
	not_found: 404,
	conflict: 409,
	payload_too_large: 413,
	timeout: 408,
	too_many_requests: 429,
	internal: 500,
};

interface ElysiaMappedError {
	status: number;
	code: ErrorCode;
	details?: unknown;
	errors?: ApiProblemError[];
}

/**
 * Maps Elysia's built-in errors (request validation, JSON parse, route miss,
 * cookie signature) onto the same `code` + `params` envelope as DomainError.
 */
const ELYSIA_ERROR_MAP: Record<string, { status: number; code: ErrorCode; hasDetails?: boolean }> = {
	VALIDATION: { status: 400, code: "validation.invalid_request", hasDetails: true },
	PARSE: { status: 400, code: "validation.invalid_request" },
	// A file whose content does not match the declared `t.File` type is the client's input.
	INVALID_FILE_TYPE: { status: 400, code: "validation.invalid_request" },
	NOT_FOUND: { status: 404, code: "not_found" },
	INVALID_COOKIE_SIGNATURE: { status: 401, code: "unauthorized" },
};

const TRANSFORM_DECODE_CHECK_MESSAGE = "Unable to decode value as it does not match the expected schema";

/**
 * The SDK ships its own TypeBox copy, so a decode failure on an SDK schema is
 * thrown by a different class than the server's: `instanceof` is false while
 * the constructor name, message and `schema`/`value`/`error` fields are the
 * same. Require all of them — an `Error` instance, the exact constructor name
 * and message, a schema record, an own `value`, and a compiler-error record
 * carrying a numeric `type` — so an unrelated error cannot be downgraded to a
 * client validation error. Encode check errors keep their own constructor
 * name and message, so they never match and stay server errors.
 */
function isTransformDecodeCheckError(error: unknown): boolean {
	if (error instanceof TransformDecodeCheckError) return true;
	if (!(error instanceof Error && isRecord(error))) return false;
	if (error.constructor.name !== "TransformDecodeCheckError" || error.message !== TRANSFORM_DECODE_CHECK_MESSAGE) return false;
	if (!(isRecord(error.schema) && "value" in error && isRecord(error.error))) return false;

	return typeof error.error.type === "number";
}

function mapElysiaError(error: unknown): ElysiaMappedError | undefined {
	// Query/body coercion decodes inbound values; a value matching no union member
	// throws this instead of Elysia's VALIDATION error, so it is the same client error.
	// Elysia normally unwraps TransformDecodeError to this error itself; accept the
	// wrapper too, judged by the same structural check on its inner error.
	if (isTransformDecodeCheckError(error)) return { status: 400, code: "validation.invalid_request" };
	if (
		error instanceof Error &&
		isRecord(error) &&
		error.constructor.name === "TransformDecodeError" &&
		isTransformDecodeCheckError(error.error)
	) {
		return { status: 400, code: "validation.invalid_request" };
	}

	if (!isRecord(error)) return undefined;

	const code = error.code;
	if (typeof code !== "string") return undefined;

	// A response that fails its own schema is a server bug, not bad client input —
	// reporting it as 400 sends clients off to "fix" a request that was fine.
	if (code === "VALIDATION" && error.type === "response") return { status: 500, code: "internal" };

	const mapped = ELYSIA_ERROR_MAP[code];
	if (!mapped) return undefined;

	const projection = mapped.hasDetails ? projectValidationError(error) : undefined;

	return {
		status: mapped.status,
		code: mapped.code,
		...(projection?.details ? { details: projection.details } : {}),
		...(projection?.errors ? { errors: projection.errors } : {}),
	};
}

interface ValidationProjection {
	details?: Array<{ path: string; message: string }> | undefined;
	errors?: ApiProblemError[];
}

const LEADING_SLASH = /^\//;

/**
 * Elysia's `error.all` entries include the offending `value`, which for auth
 * payloads can be a submitted password. Keep only path + message, and expose
 * the path as a problem pointer (body) or parameter name (query/header/path).
 */
function projectValidationError(error: Record<string, unknown>): ValidationProjection {
	if (!Array.isArray(error.all)) return {};

	const source = typeof error.type === "string" ? error.type : "";
	const details: Array<{ path: string; message: string }> = [];
	const errors: ApiProblemError[] = [];

	for (const entry of error.all) {
		if (!isRecord(entry)) continue;

		const path = typeof entry.path === "string" ? entry.path : "";
		details.push({ path, message: typeof entry.message === "string" ? entry.message : "Invalid value" });

		if (!path) continue;
		if (source === "body") errors.push({ pointer: path.startsWith("/") ? path : `/${path}` });
		else errors.push({ parameter: path.replace(LEADING_SLASH, "") });
	}

	return { details: details.length > 0 ? details : undefined, ...(errors.length > 0 ? { errors } : {}) };
}

interface ErrorResponseOptions {
	status: number;
	code: ErrorCode;
	requestId: string | undefined;
	instance: string;
	params?: Record<string, string | number | boolean | null> | undefined;
	details?: unknown;
	errors?: ApiProblemError[] | undefined;
	request: Request;
	set: SecurityHeaderSet;
}

const MAX_ERROR_DETAILS_DEPTH = 8;

/**
 * Keeps only JSON-safe data in an error envelope: primitives, arrays and plain
 * records, bounded in depth. Functions, symbols, bigints, non-finite numbers and
 * non-plain objects never reach the response.
 */
function jsonSafeDetail(value: unknown, depth: number): { ok: boolean; value?: unknown } {
	if (value === null || typeof value === "string" || typeof value === "boolean") return { ok: true, value };
	if (typeof value === "number") return Number.isFinite(value) ? { ok: true, value } : { ok: false };
	if (depth >= MAX_ERROR_DETAILS_DEPTH || typeof value !== "object") return { ok: false };
	if (Array.isArray(value)) {
		return {
			ok: true,
			value: value.map((item) => {
				const projected = jsonSafeDetail(item, depth + 1);

				return projected.ok ? projected.value : null;
			}),
		};
	}
	if (!isRecord(value)) return { ok: false };
	if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return { ok: false };
	const record: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(value)) {
		const projected = jsonSafeDetail(entry, depth + 1);
		if (projected.ok) record[key] = projected.value;
	}

	return { ok: true, value: record };
}

function projectErrorDetails(details: unknown): unknown {
	const projected = jsonSafeDetail(details, 0);

	return projected.ok ? projected.value : undefined;
}

/** The standard error envelope — every branch answers with the same shape. */
function errorResponse(options: ErrorResponseOptions): ApiErrorResponse {
	// `onError` bypasses onAfterHandle, so the error response must apply the
	// same security headers as a successful one.
	applySecurityHeaders(options.request, options.set);

	const { status, code, requestId, instance, params, details, errors } = options;
	const problem = problemDetails(status, code, instance, errors);
	const response: ApiErrorResponse = {
		type: problem.type,
		title: problem.title,
		status: problem.status,
		detail: problem.detail,
		instance: problem.instance,
		statusCode: status,
		code,
	};
	if (problem.errors) response.errors = problem.errors;
	if (params) response.params = params;
	const safeDetails = details === undefined ? undefined : projectErrorDetails(details);
	if (safeDetails !== undefined) response.details = safeDetails;
	if (requestId) response.requestId = requestId;

	return response;
}

/**
 * Elysia runs every global `mapResponse` hook over an error response returned
 * from `onError`; returning `undefined` from those hooks drops a plain-object
 * body. A `Response` carries its body through the hook chain intact, so the
 * problem envelope is always serialized into one here.
 */
function problemResponse(body: ApiErrorResponse): Response {
	return new Response(JSON.stringify(body), {
		status: body.statusCode ?? 500,
		headers: { "content-type": "application/problem+json" },
	});
}

function fallbackProblemResponse(): Response {
	const body: ApiErrorResponse = {
		type: "about:blank",
		title: "Internal Server Error",
		status: 500,
		detail: "An unexpected error occurred.",
		instance: "",
		statusCode: 500,
		code: "internal",
	};

	return problemResponse(body);
}

export const domainErrorsMiddleware = new Elysia({ name: "DomainErrors" }).onError({ as: "global" }, (context) => {
	const { set, request } = context;
	const requestError = context.error;
	try {
		const requestId = "requestId" in context && typeof context.requestId === "string" ? context.requestId : currentLogContext()?.requestId;
		// The problem `instance` is echoed back to the client and kept in logs, so a cast link in the path is redacted here too.
		const instance = redactCastLinkPath(getNormalizedPathname(request));
		const logContext = context;
		if (requestId && !set.headers["x-request-id"]) set.headers["x-request-id"] = requestId;

		// The body stays JSON-serialisable for existing clients; only the media type
		// declares the RFC 9457 semantics of the added members.
		set.headers["content-type"] = "application/problem+json";

		// A disconnected client gets an answer, not a server-failure log: the route
		// was cancelled, so whatever error surfaced is not evidence of a bug. The
		// access record is still written (info, not error), because a silent 499
		// hides who disappeared and on which route.
		if (request.signal.aborted) {
			set.status = 499;
			logRequestFailure(logContext, { status: 499, code: "client.closed_request" });

			return problemResponse(errorResponse({ status: 499, code: "client.closed_request", requestId, instance, request, set }));
		}

		if (requestError instanceof DomainError) {
			const status = statusByCategory[requestError.category];
			set.status = status;

			const params = definedParams(requestError.params);

			// Standard back-off hint: HTTP clients (and proxies) honour the header, not the JSON params.
			const retryAfter = params?.retryAfterSeconds;
			if (status === 429 && typeof retryAfter === "number" && retryAfter > 0) set.headers["retry-after"] = String(Math.ceil(retryAfter));

			// DomainError guarantees a catalogued code (constructor guard), so nothing
			// is rewritten here: the category is only the default when no code was given.
			const code = requestError.code;

			logRequestFailure(logContext, { status, code, error: requestError });

			return problemResponse(errorResponse({ status, code, requestId, instance, params, details: requestError.details, request, set }));
		}

		const mapped = mapElysiaError(requestError);
		if (mapped) {
			set.status = mapped.status;

			logRequestFailure(logContext, { status: mapped.status, code: mapped.code, error: requestError });

			return problemResponse(
				errorResponse({
					status: mapped.status,
					code: mapped.code,
					requestId,
					instance,
					details: mapped.details,
					errors: mapped.errors,
					request,
					set,
				}),
			);
		}

		// Last resort: a non-domain, non-Elysia error (typically a bug inside a
		// plugin route handler) still gets the standard envelope instead of Elysia's
		// plain-text 500.
		set.status = 500;

		logRequestFailure(logContext, { status: 500, code: "internal", error: requestError });

		return problemResponse(errorResponse({ status: 500, code: "internal", requestId, instance, request, set }));
	} catch (error) {
		// A throwing error handler must still answer the standard envelope rather
		// than letting Elysia fall back to a plain-text 500.
		logger.error("Error handler failed", error);
		set.status = 500;

		return fallbackProblemResponse();
	}
});
