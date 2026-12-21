import cors from "@elysiajs/cors";
import Elysia from "elysia";

import { responseCacheMiddleware } from "@/api/middleware/cache/response-cache.middleware";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clientIpMiddleware } from "@/api/middleware/http/client-ip.middleware";
import { compressionMiddleware } from "@/api/middleware/http/compression.middleware";
import { cookieSchemeMiddleware } from "@/api/middleware/http/cookie-scheme.middleware";
import { corsCredentialsMiddleware } from "@/api/middleware/http/cors-credentials.middleware";
import { hostAllowListMiddleware } from "@/api/middleware/http/host-allow-list.middleware";
import { openapiMiddleware, primeOpenApiSpec } from "@/api/middleware/http/openapi.middleware";
import { pluginUiCorsMiddleware } from "@/api/middleware/http/plugin-ui-cors.middleware";
import { rateLimitMiddleware } from "@/api/middleware/http/rate-limit.middleware";
import { requestBodyLimitMiddleware } from "@/api/middleware/http/request-body-limit.middleware";
import { requestDedupMiddleware } from "@/api/middleware/http/request-dedup.middleware";
import { requestLoggerMiddleware } from "@/api/middleware/http/request-logger.middleware";
import { ROBOTS_TAG_HEADER, ROBOTS_TAG_VALUE } from "@/api/middleware/security/security-headers.utils";
import { securityHeadersMiddleware } from "@/api/middleware/security/security.middleware";
import { isCastStreamPath } from "@/api/utils/route-classification.utils";
import { resolveWebDistRoot } from "@/config/server/web-dist.utils";
import { REALTIME_WEBSOCKET_OPTIONS } from "@/modules/realtime/realtime.constants";
import { getNormalizedPathname } from "@/utils/http/http.utils";
import { isRequestOriginAllowed } from "@/utils/http/origin-trust.utils";
import { resolveRequestId } from "@/utils/http/request-id.utils";
import { runWithLogContext } from "@/utils/logging/log-context.utils";

import { apiRouter } from "./routes/api.routes";
import { createLegacyApiRoutes } from "./routes/compat/api-1-6.routes";
import { metricsRoutes } from "./routes/metrics.routes";
import { robotsRoutes } from "./routes/robots.routes";
import { securityTxtRoutes } from "./routes/security-txt.routes";
import { buildWebStaticRoutes, webStaticPlugin, type WebStaticRouteHandler } from "./web/web-static.plugin";

interface HttpListenOptions {
	port: number;
	hostname: string;
	maxRequestBodySize: number;
	/** Seconds a socket may stay idle mid-request. */
	idleTimeout: number;
}

/** A Bun route handler that may defer to the Elysia fetch handler (a maybe-promise). */
type FallbackRouteHandler = (request: Request) => Response | Promise<Response> | undefined;

const FETCH_BOUNDARY = Symbol("reelvault.fetchBoundary");

type FetchHandler = (request: Request) => Response | Promise<Response>;
interface FetchHost {
	fetch: FetchHandler;
}
interface CompilableFetchHost extends FetchHost {
	compile: () => unknown;
}

/**
 * The outermost boundary around Elysia's fetch handler: every request carries a
 * validated request id through async work, and every response leaves with the
 * anti-indexing header. The security middleware already sets it on routed
 * responses, but a CORS preflight is answered from `onRequest` before any
 * after-handle hook runs, so the boundary is the one place that sees them all.
 */
export function wrapFetchBoundary(fetch: FetchHandler): FetchHandler {
	const wrapped: FetchHandler = async (request) => {
		const response = await runWithLogContext({ requestId: resolveRequestId(request.headers.get("x-request-id")) }, () => fetch(request));

		return stampRobotsTag(response);
	};
	Object.defineProperty(wrapped, FETCH_BOUNDARY, { value: true });

	return wrapped;
}

function installFetchBoundary(app: FetchHost): void {
	const current = app.fetch;
	if (Reflect.get(current, FETCH_BOUNDARY) === true) return;

	Object.defineProperty(app, "fetch", { value: wrapFetchBoundary(current), configurable: true, writable: true });
}

/** Routed responses already carry it from the security middleware; only a response that skipped that hook (a preflight) needs the stamp. */
function stampRobotsTag(response: Response): Response {
	if (response.headers.get(ROBOTS_TAG_HEADER) !== ROBOTS_TAG_VALUE) response.headers.set(ROBOTS_TAG_HEADER, ROBOTS_TAG_VALUE);

	return response;
}

/** Elysia recompiles its fetch handler in `compile()` (called by `listen`); rewrap it after every compile. */
function keepFetchBoundaryAcrossCompile(app: CompilableFetchHost): void {
	const compile = app.compile.bind(app);
	Object.defineProperty(app, "compile", {
		value: () => {
			const compiled = compile();
			installFetchBoundary(app);

			return compiled;
		},
		configurable: true,
		writable: true,
	});
	installFetchBoundary(app);
}

/** Boot-enumerated Bun static routes for the web dist, falling back to Elysia when the root changes. */
function webStaticServerRoutes(
	fallbackFetch: FetchHandler,
): Record<string, { GET: FallbackRouteHandler; HEAD: FallbackRouteHandler }> | undefined {
	const webDistRoot = resolveWebDistRoot();
	if (!webDistRoot) return undefined;

	const enumerated = buildWebStaticRoutes(webDistRoot);
	const wrapped: Record<string, { GET: FallbackRouteHandler; HEAD: FallbackRouteHandler }> = {};
	for (const [routePath, route] of Object.entries(enumerated)) {
		const withFallback =
			(handler: WebStaticRouteHandler): FallbackRouteHandler =>
			(request) =>
				handler(request) ?? fallbackFetch(request);
		wrapped[routePath] = { GET: withFallback(route.GET), HEAD: withFallback(route.HEAD) };
	}

	return Object.keys(wrapped).length > 0 ? wrapped : undefined;
}

/** What the composition root does with the server: start it and stop it, and tests send it requests. */
export interface HttpApp {
	listen(options: HttpListenOptions, callback: () => void): void;
	stop(force?: boolean): Promise<void>;
	handle(request: Request): Promise<Response>;
}

const operatorRoutes = new Elysia().use(metricsRoutes).use(robotsRoutes).use(securityTxtRoutes);

/** The HTTP server: the middleware stack in its required order, the API router and the bundled web UI. */
export function createHttpApp(): HttpApp {
	// Setup Elysia — domainErrorsMiddleware catches DomainError subclasses and maps
	// them to structured API responses (400/401/403/404/409/408/429/500).
	//
	// encodeSchema: false skips Elysia's response-transform encoding. SDK entity
	// schemas carry `t.Date()` transforms, and running them over every uncached
	// payload costs CPU. `JSON.stringify` writes a Date as the same ISO string the
	// transform produces. Response validation and unknown-field stripping still run.
	// One difference: a number in a Date field now passes the response check and is
	// served as a number, where it used to fail with a 422. The response-cache hit
	// path has always served pre-serialized bodies without the transform.
	// Socket transport bounds are server-wide Bun options; Elysia drops the ones declared in `.ws(...)`.
	const app = new Elysia({ name: "ReelVault", aot: true, encodeSchema: false, websocket: REALTIME_WEBSOCKET_OPTIONS })
		// First, so every later hook and handler reads the cookies in the form Better Auth expects.
		.use(cookieSchemeMiddleware)
		.use(domainErrorsMiddleware)
		.use(hostAllowListMiddleware)
		.use(securityHeadersMiddleware)
		.use(requestLoggerMiddleware)
		// Response cache before dedup, so a hit never builds dedup keys or a leader
		// entry; misses fall through to dedup and still coalesce.
		.use(responseCacheMiddleware)
		.use(requestDedupMiddleware)
		.use(compressionMiddleware)
		// Before CORS, so its preflight answer carries the per-path credentials decision:
		// trusted origins get them, cast-stream paths (any receiver origin) never do.
		.use(corsCredentialsMiddleware)
		.use(pluginUiCorsMiddleware)
		.use(
			cors({
				origin: (request) => isCastStreamPath(getNormalizedPathname(request)) || isRequestOriginAllowed(request),
				methods: "GET, POST, PUT, DELETE, PATCH, OPTIONS",
				// Cache successful preflights for 10 minutes instead of the plugin's 5-second default.
				maxAge: 600,
				allowedHeaders: [
					"Content-Type",
					"Authorization",
					"Idempotency-Key",
					"x-requested-with",
					"x-profile-id",
					"x-setup-token",
					"x-registration-invite",
					"x-api-key",
					"x-client-shell",
					"x-request-id",
				],
				// Browser clients need explicit access to these non-simple response headers.
				exposeHeaders: [
					"Content-Disposition",
					"ETag",
					"Retry-After",
					"X-Request-Id",
					"X-RateLimit-Limit",
					"X-RateLimit-Remaining",
					"X-RateLimit-Reset",
					"X-Health-Fresh",
					"X-Diagnostics-Version",
					"X-Diagnostics-Entries",
					"X-Diagnostics-Log-Lines",
					"X-Diagnostics-Errors",
					"X-Diagnostics-Bytes",
					"X-Diagnostics-Generated-At",
				],
			}),
		)
		// Before parsing, auth or rate limiting: an oversized declared body never reaches a handler.
		.use(requestBodyLimitMiddleware)
		// Public API reference; OPENAPI_DOCS_ENABLED=false unregisters it entirely.
		.use(openapiMiddleware)
		// Must precede every consumer of the client IP (rate limiter, auth, audit).
		.use(clientIpMiddleware)
		.use(rateLimitMiddleware)
		.use(apiRouter)
		// 1.6 clients until their update lands: translations onto the router above, outside its contract table.
		.use(createLegacyApiRoutes((request) => apiRouter.handle(request)))
		// Root-level operator paths before the SPA wildcard; scrapers need no /v1 prefix.
		.use(operatorRoutes)
		// After the API router: the wildcard serves the bundled web UI without ever
		// shadowing /v1 or /openapi (API paths yield to keep the JSON 404 envelope).
		.use(webStaticPlugin);

	// Carry the validated request id (and, after auth, the caller ids) through the
	// whole async request so service and query logs correlate with the access line.
	keepFetchBoundaryAcrossCompile(app);

	return {
		listen: (options, callback) => {
			// Elysia merges `serve.routes` into Bun.serve ahead of the fetch handler,
			// so boot-enumerated assets skip the middleware stack; a changed web root
			// falls back to app.fetch, which re-stats.
			const routes = webStaticServerRoutes((request) => app.fetch(request));
			if (routes) app.config.serve = { routes };

			// Prime the spec synchronously at boot (through the plugin's generator,
			// never its memoizing route handler); failure is logged by the primer and
			// the lazy capture path remains the fallback.
			primeOpenApiSpec(app);

			app.listen(options, callback);
		},
		stop: async (force = false) => {
			await app.stop(force);
		},
		handle: async (request) => await app.handle(request),
	};
}
