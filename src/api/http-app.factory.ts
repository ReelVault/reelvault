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
import { rateLimitMiddleware } from "@/api/middleware/http/rate-limit.middleware";
import { requestBodyLimitMiddleware } from "@/api/middleware/http/request-body-limit.middleware";
import { requestDedupMiddleware } from "@/api/middleware/http/request-dedup.middleware";
import { requestLoggerMiddleware } from "@/api/middleware/http/request-logger.middleware";
import { securityHeadersMiddleware } from "@/api/middleware/security/security.middleware";
import { isCastStreamPath } from "@/api/utils/route-classification.utils";
import { resolveWebDistRoot } from "@/config/server/web-dist.utils";
import { getNormalizedPathname } from "@/utils/http/http.utils";
import { isRequestOriginAllowed } from "@/utils/http/origin-trust.utils";
import { apiRouter } from "./routes/api.routes";
import { createLegacyApiRoutes } from "./routes/compat/api-1-6.routes";
import { metricsRoutes } from "./routes/metrics.routes";
import { buildWebStaticRoutes, type WebStaticRouteHandler, webStaticPlugin } from "./web/web-static.plugin";

interface HttpListenOptions {
	port: number;
	hostname: string;
	maxRequestBodySize: number;
	/** Seconds a socket may stay idle mid-request. */
	idleTimeout: number;
}

/** A Bun route handler that may defer to the Elysia fetch handler (a maybe-promise). */
type FallbackRouteHandler = (request: Request) => Response | Promise<Response> | undefined;

/** What the composition root does with the server: start it and stop it, and tests send it requests. */
export interface HttpApp {
	listen(options: HttpListenOptions, callback: () => void): void;
	stop(force?: boolean): Promise<void>;
	handle(request: Request): Promise<Response>;
}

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
	const app = new Elysia({ name: "ReelVault", aot: true, encodeSchema: false })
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
		.use(
			cors({
				origin: (request) => isCastStreamPath(getNormalizedPathname(request)) || isRequestOriginAllowed(request),
				methods: "GET, POST, PUT, DELETE, PATCH, OPTIONS",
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
				],
				// Browser clients need explicit access to these non-simple response headers.
				exposeHeaders: [
					"ETag",
					"Retry-After",
					"X-RateLimit-Limit",
					"X-RateLimit-Remaining",
					"X-RateLimit-Reset",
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
		// Root-level scrape path before the SPA wildcard; scrapers need no /v1 prefix.
		.use(metricsRoutes)
		// After the API router: the wildcard serves the bundled web UI without ever
		// shadowing /v1 or /openapi (API paths yield to keep the JSON 404 envelope).
		.use(webStaticPlugin);

	return {
		listen: (options, callback) => {
			// Boot-enumerated Bun static routes for the web dist: Elysia merges
			// `serve.routes` into its Bun.serve call ahead of the fetch handler, so
			// enumerated assets skip the middleware stack and the wildcard's
			// per-request stats. A handler that yields (web root changed since
			// enumeration) is wrapped back to app.fetch, which re-stats.
			const webDistRoot = resolveWebDistRoot();
			if (webDistRoot) {
				const enumerated = buildWebStaticRoutes(webDistRoot);
				const wrapped: Record<string, { GET: FallbackRouteHandler; HEAD: FallbackRouteHandler }> = {};
				for (const [routePath, route] of Object.entries(enumerated)) {
					const withFallback =
						(handler: WebStaticRouteHandler): FallbackRouteHandler =>
						(request) =>
							handler(request) ?? app.fetch(request);
					wrapped[routePath] = { GET: withFallback(route.GET), HEAD: withFallback(route.HEAD) };
				}
				if (Object.keys(wrapped).length > 0) app.config.serve = { routes: wrapped };
			}

			// Prime the spec synchronously at boot (direct handler call, no
			// synthetic request); failure is logged by the primer and the
			// lazy capture path remains the fallback.
			primeOpenApiSpec(app);

			app.listen(options, callback);
		},
		stop: async (force = false) => {
			await app.stop(force);
		},
		handle: async (request) => await app.handle(request),
	};
}
