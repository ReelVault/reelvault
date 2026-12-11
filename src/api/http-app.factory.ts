import cors from "@elysiajs/cors";
import Elysia from "elysia";
import { isCastStreamPath } from "@/api/utils/route-classification.utils";
import { getNormalizedPathname } from "@/utils/http/http.utils";
import { isOriginAllowed } from "@/utils/http/origin-trust.utils";
import { clientIpMiddleware } from "./middleware/client-ip.middleware";
import { compressionMiddleware } from "./middleware/compression.middleware";
import { cookieSchemeMiddleware } from "./middleware/cookie-scheme.middleware";
import { corsCredentialsMiddleware } from "./middleware/cors-credentials.middleware";
import { domainErrorsMiddleware } from "./middleware/domain-errors.middleware";
import { hostAllowListMiddleware } from "./middleware/host-allow-list.middleware";
import { openapiMiddleware } from "./middleware/openapi.middleware";
import { rateLimitMiddleware } from "./middleware/rate-limit.middleware";
import { requestBodyLimitMiddleware } from "./middleware/request-body-limit.middleware";
import { requestDedupMiddleware } from "./middleware/request-dedup.middleware";
import { requestLoggerMiddleware } from "./middleware/request-logger.middleware";
import { responseCacheMiddleware } from "./middleware/response-cache.middleware";
import { securityHeadersMiddleware } from "./middleware/security.middleware";
import { apiRouter } from "./routes/api.routes";
import { metricsRoutes } from "./routes/metrics.routes";
import { webStaticPlugin } from "./web/web-static.plugin";

interface HttpListenOptions {
	port: number;
	hostname: string;
	maxRequestBodySize: number;
	/** Seconds a socket may stay idle mid-request. */
	idleTimeout: number;
}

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
		.use(requestDedupMiddleware)
		.use(responseCacheMiddleware)
		.use(compressionMiddleware)
		// Before CORS, so its preflight answer carries the per-path credentials decision:
		// trusted origins get them, cast-stream paths (any receiver origin) never do.
		.use(corsCredentialsMiddleware)
		.use(
			cors({
				origin: (request) =>
					isCastStreamPath(getNormalizedPathname(request)) || isOriginAllowed(request.headers.get("origin"), undefined, request.url),
				methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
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
		// Root-level scrape path before the SPA wildcard; scrapers need no /v1 prefix.
		.use(metricsRoutes)
		// After the API router: the wildcard serves the bundled web UI without ever
		// shadowing /v1 or /openapi (API paths yield to keep the JSON 404 envelope).
		.use(webStaticPlugin);

	return {
		listen: (options, callback) => {
			app.listen(options, callback);
		},
		stop: async (force = false) => {
			await app.stop(force);
		},
		handle: async (request) => await app.handle(request),
	};
}
