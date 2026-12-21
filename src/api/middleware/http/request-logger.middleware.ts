import { Elysia } from "elysia";

import { unwrapRouteResponse } from "@/api/utils/http-response.utils";
import { redactCastLinkPath } from "@/modules/streaming/cast/cast-token.utils";
import { getStampedClientIp } from "@/utils/http/client-ip.utils";
import { getNormalizedPathname } from "@/utils/http/http.utils";
import { resolveRequestId } from "@/utils/http/request-id.utils";
import { currentLogContext, updateLogContextRequestId } from "@/utils/logging/log-context.utils";
import { createLogger, isInfoLevelEnabled, logAccessRecord } from "@/utils/logging/logger.utils";

const logger = createLogger("RequestLogger");

interface AuthContext {
	user?: { id: string } | null | undefined;
	profile?: { id: string } | null | undefined;
}

interface LogContext {
	request: Request;
	set: { status?: number | string };
	requestId?: string;
	requestPath?: string;
	requestStartedAt?: number;
}

/**
 * The status a response is sent with. A `Response` carries its own; a `status(code, body)` result is applied to the
 * context only after the hook runs, so its code is read from the result itself. Anything else takes the context status.
 */
export function responseStatus(responseValue: unknown, set: { status?: number | string }): number {
	return unwrapRouteResponse(responseValue, set).status;
}

/** The path the derive already normalized (and redacted), or the request's own when no context set it. */
function requestPathOf(context: LogContext): string {
	return context.requestPath ?? getNormalizedPathname(context.request);
}

function extractLogMeta(context: LogContext & Partial<AuthContext>, extra?: Record<string, unknown>): Record<string, unknown> {
	const { request, requestId, requestStartedAt, user, profile } = context;
	const method = request.method;
	const path = requestPathOf(context);
	const durationMs = Math.round(performance.now() - (requestStartedAt ?? performance.now()));
	const meta: Record<string, unknown> = { requestId, path, method, durationMs, ...extra };
	const clientIp = getStampedClientIp(request.headers);
	if (clientIp) meta.clientIp = clientIp;
	if (user?.id) meta.userId = user.id;

	if (profile?.id) meta.profileId = profile.id;

	return meta;
}

/**
 * Paths polled on a timer (Docker's healthcheck, Prometheus scrapes): their
 * successful requests are pure volume in the access log, so only failures of
 * these paths are logged. Failures go through {@link logRequestFailure}.
 */
const HEALTH_ACCESS_PATH = "/v1/health";
const METRICS_ACCESS_PATH = "/metrics";

function isQuietAccessPath(path: string): boolean {
	if (path === METRICS_ACCESS_PATH) return true;
	if (!path.startsWith(HEALTH_ACCESS_PATH)) return false;

	return path.length === HEALTH_ACCESS_PATH.length || path[HEALTH_ACCESS_PATH.length] === "/";
}

/**
 * Logs a failed request. Called by the error middleware because Elysia stops at
 * the first `onError` handler that returns a response — the error middleware
 * always returns one, so a request logger's own `onError` would never run.
 */
export function logRequestFailure(
	context: LogContext & Partial<AuthContext>,
	outcome: { status: number; code?: string | undefined; error?: unknown },
): void {
	const meta = extractLogMeta(context, { status: outcome.status, code: outcome.code });
	const { method, path } = meta;
	const suffix = outcome.code === undefined ? "" : ` (${outcome.code})`;

	if (outcome.status < 500) {
		// A 4xx is the caller's request, not a server fault: the dashboard's
		// "errors" view and the error log stay for 5xx and crashes. The access
		// fast path writes the same fields and values when it is available
		// (field order can differ from pino once the log context carries
		// identity fields).
		const message = `${String(method)} ${String(path)} → ${String(outcome.status)}${suffix}`;
		if (!logAccessRecord(message, meta)) logger.info(message, meta);
	} else {
		logger.error(`${String(method)} ${String(path)} → ${String(outcome.status)}${suffix}`, outcome.error, meta);
	}
}

/**
 * Structured access log middleware.
 * Logs method, path, status code, duration and userId for every successful
 * request. Failures are logged by `domainErrorsMiddleware` via
 * `logRequestFailure` (see that middleware for why).
 */
export const requestLoggerMiddleware = new Elysia({ name: "RequestLogger" })
	.derive({ as: "global" }, ({ request, set }) => {
		const logContext = currentLogContext();
		const requestId = logContext?.requestId ?? resolveRequestId(request.headers.get("x-request-id"));
		updateLogContextRequestId(requestId);
		set.headers["x-request-id"] = requestId;

		return {
			requestId,
			// A cast link is a bearer credential that lives in the path, so logs only ever see it redacted.
			requestPath: redactCastLinkPath(getNormalizedPathname(request)),
			requestStartedAt: performance.now(),
		};
	})
	.onAfterHandle({ as: "global" }, (context) => {
		const { responseValue, set } = context;
		const status = responseStatus(responseValue, set);
		// Both the fast path and the pino fallback are info-level. Building a
		// record nobody will write is pure work at warn/error.
		if (!isInfoLevelEnabled()) return;
		// Health checks and metric scrapes run every few seconds: their successes
		// carry no diagnostic value, so the path is checked before the record
		// (duration math, client IP header read) is built for it.
		if (status < 400 && isQuietAccessPath(requestPathOf(context))) return;
		const meta = extractLogMeta(context, { status });
		const message = `${String(meta.method)} ${String(meta.path)} → ${String(status)}`;
		// Production JSON console logs through the access fast path; development
		// (pino-pretty) and tests fall back to the regular logger.
		if (!logAccessRecord(message, meta)) logger.info(message, meta);
	});
