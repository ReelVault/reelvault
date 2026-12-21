import { Elysia } from "elysia";

import { authMiddleware, requireUnlockedAdminProfile } from "@/api/middleware/auth/auth.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { env } from "@/config/env.config";
import { metricsService } from "@/services/server/metrics.service";
import { constantTimeEquals } from "@/utils/crypto/crypto.utils";
import { DomainError } from "@/utils/errors/domain.errors";

const BEARER_PREFIX = "Bearer ";
const METRICS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

/** A configured token is the machine credential; it never falls back to the session store. */
function hasMetricsToken(request: Request): boolean {
	const token = env.METRICS_TOKEN;
	if (!token) return false;

	const authorization = request.headers.get("authorization");
	if (!authorization?.startsWith(BEARER_PREFIX)) return false;

	return constantTimeEquals(authorization.slice(BEARER_PREFIX.length), token);
}

/**
 * Prometheus scrape endpoint, mounted at the root so ordinary scrapers do not
 * need the `/v1` prefix or a client library. It exposes counts only: no paths,
 * names or secret values appear in the exposition.
 */
export const metricsRoutes = new Elysia({ tags: ["Operations"] })
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.get(
		"/metrics",
		async ({ request, user, profile, profileLocked, apiKey }) => {
			if (!hasMetricsToken(request)) {
				// A read-only key never scrapes as an administrator, GET included.
				if (apiKey?.scope === "read_only") {
					throw new DomainError("forbidden", "This API key is read-only", { code: "api_key.read_only" });
				}
				if (user?.role !== "admin") {
					throw new DomainError("unauthorized", "Metrics require an admin session or a configured token", {
						code: "metrics.unauthorized",
					});
				}
				// The same rule as every admin route: a profile locked by its policy does not act as an administrator.
				await requireUnlockedAdminProfile(profile, profileLocked);
			}

			const body = await metricsService.render();

			return new Response(body, {
				headers: { "content-type": METRICS_CONTENT_TYPE, "cache-control": "no-store" },
			});
		},
		{
			rateLimit: routeLimit("metrics", 60),
			detail: {
				operationId: "getMetrics",
				summary: "Scrape server metrics",
				description:
					"Prometheus text exposition of process, stream, catalog, worker queue, backup and build metrics. " +
					"Requires an authenticated admin session; when METRICS_TOKEN is configured, `Authorization: Bearer <token>` is accepted instead.",
			},
		},
	);
