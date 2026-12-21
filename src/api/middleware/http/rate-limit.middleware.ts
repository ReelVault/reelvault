import { Elysia } from "elysia";

import { isHealthPath, isImageAssetPath, isPlaybackSegmentPath, isPluginUiPath, isV1Path } from "@/api/utils/route-classification.utils";
import { effectiveRouteMax } from "@/config/rate-limit-overrides.utils";
import { serverConfig } from "@/config/server/server.config";
import { MINUTE } from "@/config/server/server.constants";
import { redactCastLinkPath } from "@/modules/streaming/cast/cast-token.utils";
import { recordSecurityEvent } from "@/services/admin/audit/security-audit.utils";
import { InMemoryRateLimiter } from "@/utils/cache/in-memory.limiter";
import { DomainError } from "@/utils/errors/domain.errors";
import { getRequestClientIp, toRateLimitKey } from "@/utils/http/client-ip.utils";
import { getNormalizedPathname } from "@/utils/http/http.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { isRecord } from "@/utils/types/type.utils";

const logger = createLogger("RateLimit");
const rateLimiter = new InMemoryRateLimiter();
/**
 * Denied requests are audited at most once per limiter key and window: a flood
 * that keeps a bucket over its limit must not turn every 429 into an audit row
 * and log line. The limiter caps and sweeps its map like the request limiter.
 */
const denialAuditLimiter = new InMemoryRateLimiter();
const DENIAL_AUDIT_MAX_PER_WINDOW = 1;

/**
 * Requests that already paid the global consume, so the 1.6 compat layer can skip the duplicate
 * consume on its inner dispatch (the per-route macro still counts the inner route once). Keyed
 * by the Request object itself: only server code that held that object can mark a target.
 */
const globalConsumedRequests = new WeakSet<Request>();
const compatSkippedRequests = new WeakSet<Request>();

/** Marks `target` to skip the global consume `source` already paid. */
export function markCompatRateLimitReuse(source: Request, target: Request): void {
	if (globalConsumedRequests.has(source)) compatSkippedRequests.add(target);
}

/**
 * A route parameter may become a bucket segment only when it is a bounded,
 * safe identifier. Anything else shares one constant bucket: appending an
 * arbitrary value let a caller mint unlimited buckets and push live login/2FA
 * counters out of the limiter at its cap.
 */
const SAFE_PER_PARAM_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const UNSAFE_PER_PARAM_SEGMENT = "~invalid";

function perParamBucketSegment(value: unknown): string {
	if (typeof value === "string" && SAFE_PER_PARAM_PATTERN.test(value)) return value;

	return UNSAFE_PER_PARAM_SEGMENT;
}

/** A bounded user-supplied body field (the login e-mail) as a bucket segment; invalid or oversized values pool together. */
function perBodyBucketSegment(value: unknown): string {
	if (typeof value !== "string") return UNSAFE_PER_PARAM_SEGMENT;
	const normalized = value.trim().toLowerCase();
	if (normalized.length === 0 || normalized.length > 320) return UNSAFE_PER_PARAM_SEGMENT;

	return encodeURIComponent(normalized);
}

/**
 * The rate-limit budget of a route: the bucket name, the request count and the
 * window they count in.
 *
 * The window is the only part every route shares, so it lives here instead of
 * in each route's own options.
 */
export function routeLimit(name: string, max: number, windowMs: number = MINUTE): { name: string; max: number; windowMs: number } {
	return { name, max, windowMs };
}

interface RateLimitContext {
	user?: { id: string; role?: string } | null | undefined;
	profile?: { id: string } | null | undefined;
	server?: Parameters<typeof getRequestClientIp>[1] | undefined;
}

function setRateLimitHeaders(headers: unknown, limit: number, remaining: number, resetMs: number): void {
	const reset = String(Math.ceil(resetMs / 1000));
	if (headers instanceof Headers) {
		headers.set("X-RateLimit-Limit", String(limit));
		headers.set("X-RateLimit-Remaining", String(remaining));
		headers.set("X-RateLimit-Reset", reset);
	} else if (isRecord(headers)) {
		headers["X-RateLimit-Limit"] = String(limit);
		headers["X-RateLimit-Remaining"] = String(remaining);
		headers["X-RateLimit-Reset"] = reset;
	}
}

function hasRateLimitHeaders(headers: unknown): boolean {
	if (headers instanceof Headers) return headers.has("X-RateLimit-Limit");

	return isRecord(headers) && "X-RateLimit-Limit" in headers;
}

function throwRateLimitExceeded(resetMs: number): never {
	throw new DomainError("too_many_requests", "Too many requests. Try again later.", {
		code: "rate_limit.exceeded",
		params: { retryAfterSeconds: Math.ceil(resetMs / 1000) },
	});
}

function denyRateLimit(input: {
	scope: "route" | "global";
	route: string;
	key: string;
	windowMs: number;
	request: Request;
	userId?: string | undefined;
	resetMs: number;
}): never {
	const retryAfterSeconds = Math.ceil(input.resetMs / 1000);
	const shouldAudit = denialAuditLimiter.consume(input.key, DENIAL_AUDIT_MAX_PER_WINDOW, input.windowMs).allowed;
	if (shouldAudit) {
		recordSecurityEvent(logger, {
			action: "create",
			resourceType: "auth.rate_limit",
			resourceId: input.route,
			after: {
				outcome: "denied",
				code: "rate_limit.exceeded",
				scope: input.scope,
				route: input.route,
				path: redactCastLinkPath(getNormalizedPathname(input.request)),
				retryAfterSeconds,
			},
			context: { actorUserId: input.userId, headers: input.request.headers },
		});
	}

	throwRateLimitExceeded(input.resetMs);
}

/** Forgets every counted request. Test suites that send many requests through one process call this between tests. */
export function clearRateLimitBuckets(): void {
	rateLimiter.clear();
	denialAuditLimiter.clear();
}

const UNKNOWN_CLIENT_ADDRESS = "unknown";

/**
 * Warns at most once per cleanup window when no client address can be resolved: every such
 * client shares one rate-limit bucket, and without the line a global 429 in an unusual runtime
 * (unix socket, exotic server) is undiagnosable. Returns whether this call logged.
 */
let lastUnknownAddressWarnAt = Number.NEGATIVE_INFINITY;
export function warnUnknownClientAddressOnce(now: number): boolean {
	if (now - lastUnknownAddressWarnAt < serverConfig.api.rateLimit.cleanupWindowMs) return false;
	lastUnknownAddressWarnAt = now;
	logger.warn("Client address could not be resolved; every such client shares one rate-limit bucket");

	return true;
}

function getClientIp(request: Request, server: RateLimitContext["server"]): string {
	const ip = getRequestClientIp(request, server);
	if (ip === null) {
		warnUnknownClientAddressOnce(Date.now());

		return UNKNOWN_CLIENT_ADDRESS;
	}

	return toRateLimitKey(ip);
}

/**
 * The OpenAPI surface is mounted before this middleware in the app chain, so the
 * global budget never sees it; it carries its own per-address bucket instead of
 * being unthrottled. Generous for a human browsing the reference, bounded for a
 * script.
 */
const OPENAPI_LIMIT = routeLimit("openapi", 60);

/** Consumes the OpenAPI surface's budget; called by the OpenAPI middleware's hook for its own paths. */
export function enforceOpenApiBudget(context: { request: Request; server: RateLimitContext["server"]; set: { headers: unknown } }): void {
	const key = `${OPENAPI_LIMIT.name}:ip:${getClientIp(context.request, context.server)}`;
	const result = rateLimiter.consume(key, OPENAPI_LIMIT.max, OPENAPI_LIMIT.windowMs, Date.now(), OPENAPI_LIMIT.name);
	setRateLimitHeaders(context.set.headers, OPENAPI_LIMIT.max, result.remaining, result.resetMs);
	if (!result.allowed) {
		denyRateLimit({
			scope: "route",
			route: OPENAPI_LIMIT.name,
			key,
			windowMs: OPENAPI_LIMIT.windowMs,
			request: context.request,
			resetMs: result.resetMs,
		});
	}
}

export function isExemptFromGlobalLimit(request: Request): boolean {
	if (request.method === "OPTIONS") return true;

	const pathname = getNormalizedPathname(request);
	if (isHealthPath(pathname)) return true;

	if (isImageAssetPath(pathname)) return true;

	// Plugin UI bundles are loaded as ESM modules; throttling them breaks the UI.
	if (isPluginUiPath(pathname)) return true;

	if (isPlaybackSegmentPath(pathname)) return true;

	// Page loads and SPA assets outside the API are cheap and precompressed —
	// a 429 here would render raw JSON instead of the app's own error screen.
	if ((request.method === "GET" || request.method === "HEAD") && !isV1Path(pathname)) return true;

	return false;
}

/** The user, profile and route params the request is acting on, read from the Elysia context. */
function readRequestSubject(context: object) {
	const user = "user" in context && isRecord(context.user) ? context.user : undefined;
	const profile = "profile" in context && isRecord(context.profile) ? context.profile : undefined;
	const params = "params" in context && isRecord(context.params) ? context.params : undefined;

	return {
		userId: user && typeof user.id === "string" ? user.id : undefined,
		profileId: profile && typeof profile.id === "string" ? profile.id : undefined,
		params,
	};
}

export const rateLimitMiddleware = new Elysia({ name: "RateLimitMiddleware" })
	.macro({
		rateLimit: (options: { name: string; max: number; windowMs: number; perParam?: string; perBody?: string }) => ({
			beforeHandle(context) {
				const { userId, profileId, params } = readRequestSubject(context);
				const { request, server, set } = context;

				const routeMax = effectiveRouteMax(options.name, options.max, serverConfig.api.rateLimit.routeMultiplier);
				// Anonymous callers share one identity bucket per IP (never a global
				// "anonymous" bucket — five bad logins must not lock out the world).
				const identity = profileId ?? userId ?? `ip:${getClientIp(request, server)}`;
				// `perParam` gives every value of a route parameter (e.g. a plugin id) its own bucket,
				// so one chatty plugin cannot exhaust the budget of all the others. Values that fail
				// the bounded safe-id shape share one bucket instead of minting a new one.
				const scoped = options.perParam ? perParamBucketSegment(params?.[options.perParam]) : "";
				// `perBody` keys the route budget by a body field beside the caller identity, so
				// different accounts behind one NAT address keep separate login budgets.
				const body = "body" in context && isRecord(context.body) ? context.body : undefined;
				const bodyScope = options.perBody && body ? `:${perBodyBucketSegment(body[options.perBody])}` : "";
				const key = `${options.name}${scoped ? `:${scoped}` : ""}${bodyScope}:${identity}`;
				const result = rateLimiter.consume(key, routeMax, options.windowMs, Date.now(), options.name);
				// The route's budget is reported on every answer, so clients can pace themselves before a 429.
				setRateLimitHeaders(set.headers, routeMax, result.remaining, result.resetMs);
				if (!result.allowed) {
					denyRateLimit({
						scope: "route",
						route: options.name,
						key,
						windowMs: options.windowMs,
						request,
						userId,
						resetMs: result.resetMs,
					});
				}
			},
		}),
	})
	.derive({ as: "global" }, (context) => {
		const { request, server, set } = context;
		if (isExemptFromGlobalLimit(request)) return {};

		const globalMax = serverConfig.api.rateLimit.globalMax;
		const globalWindowMs = serverConfig.api.rateLimit.globalWindowMs;
		// A compat dispatch target whose outer request already paid this consume skips it; the
		// outer onAfterHandle still reports that consume's headers on the answer.
		if (compatSkippedRequests.has(request)) {
			compatSkippedRequests.delete(request);

			return {};
		}

		const ip = getClientIp(request, server);
		const key = `global:${ip}`;
		const result = rateLimiter.consume(key, globalMax, globalWindowMs, Date.now(), "global");
		globalConsumedRequests.add(request);

		if (!result.allowed) {
			const { userId } = readRequestSubject(context);
			setRateLimitHeaders(set.headers, globalMax, result.remaining, result.resetMs);
			denyRateLimit({
				scope: "global",
				route: "global",
				key,
				windowMs: globalWindowMs,
				request,
				userId,
				resetMs: result.resetMs,
			});
		}

		return {
			rateLimitHeaders: result,
			rateLimitMax: globalMax,
		};
	})
	.onAfterHandle({ as: "global" }, ({ responseValue, set, rateLimitHeaders, rateLimitMax }) => {
		if (rateLimitHeaders) {
			const target = responseValue instanceof Response ? responseValue.headers : set.headers;
			// A route with its own budget already reported that budget in beforeHandle; the global one must not replace it.
			if (!(hasRateLimitHeaders(target) || hasRateLimitHeaders(set.headers))) {
				setRateLimitHeaders(target, rateLimitMax, rateLimitHeaders.remaining, rateLimitHeaders.resetMs);
			}
		}

		return responseValue;
	})
	.as("global");
