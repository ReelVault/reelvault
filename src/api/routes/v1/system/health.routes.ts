import { HealthLiveResponseSchema, HealthResponseSchema, type HealthStatus } from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";

import { authMiddleware, isAdminFragmentCaller } from "@/api/middleware/auth/auth.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel } from "@/api/schemas/common/common.schema";
import { healthService } from "@/services/server/health.service";
import { coerceBoolean } from "@/utils/types/type.utils";

/**
 * What a caller who is not an administrator sees: whether each subsystem is up,
 * without the host's free disk and memory, its uptime or its environment name.
 */
function withoutHostDetails(result: HealthStatus): HealthStatus {
	return {
		...result,
		uptime: 0,
		environment: "",
		subsystems: result.subsystems.map(({ name, status }) => ({ name, status })),
	};
}

/**
 * The one caller rule for host details on every health surface: an administrator
 * acting under an unlocked profile, never through a read-only API key. Everyone
 * else — anonymous probes included — gets the redacted public result.
 */
async function isAdminHealthCaller(
	user: { role: string } | null | undefined,
	profile: { policyId: string | null } | null | undefined,
	profileLocked: boolean | undefined,
	apiKey: { id: string; scope: "read_only" | "full" } | null | undefined,
): Promise<boolean> {
	return await isAdminFragmentCaller(user, profile, profileLocked, apiKey);
}

export const healthRoutes = new Elysia({
	prefix: "/health",
	tags: ["Health"],
})
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.model({
		"health.response": HealthResponseSchema,
	})
	.get(
		"/live",
		async ({ user, profile, profileLocked, apiKey }) => {
			const isAdmin = await isAdminHealthCaller(user, profile, profileLocked, apiKey);

			return { status: "ok" as const, uptime: isAdmin ? process.uptime() : 0 };
		},
		{
			rateLimit: routeLimit("health-live", 120),
			response: { 200: HealthLiveResponseSchema, 429: "error.response" },
			detail: {
				operationId: "getHealthLive",
				summary: "Liveness probe: the process is up",
				security: [],
				description:
					"Liveness probe: the process is up. Probes no dependency, so it never fails while the server runs. Public and unauthenticated; the process uptime is withheld unless the caller is an administrator, exactly as on `GET /health`.",
			},
		},
	)
	.get(
		"/ready",
		async ({ status, user, profile, profileLocked, apiKey }) => {
			const [isAdmin, checked] = await Promise.all([isAdminHealthCaller(user, profile, profileLocked, apiKey), healthService.checkReady()]);
			const result = isAdmin ? checked : withoutHostDetails(checked);

			return result.status === "ok" ? result : status(503, result);
		},
		{
			rateLimit: routeLimit("health-ready", 120),
			response: { 200: "health.response", 429: "error.response", 503: "health.response" },
			detail: {
				operationId: "getHealthReady",
				summary: "Readiness probe: 200 when the database responds, 503 otherwise",
				security: [],
				description:
					"Readiness probe: 200 when the database responds, 503 otherwise. Public and unauthenticated; host details (uptime, environment, subsystem messages) are withheld unless the caller is an administrator, exactly as on `GET /health`.",
			},
		},
	)
	.get(
		"/",
		async ({ query, set, status, user, profile, profileLocked, apiKey, request }) => {
			// `?fresh=true` bypasses the cache and runs synchronous DB/IO probes, so
			// it is admin-only. Anonymous liveness probes get the cached result;
			// the dedicated route limit still bounds request volume (the global
			// limiter exempts /health). A read-only key gets the public result,
			// and so does an administrator under a switch-locked profile: the same
			// profile lock every other admin surface applies, downgraded here to
			// the public result this route already serves everyone else.
			const isAdmin = await isAdminHealthCaller(user, profile, profileLocked, apiKey);
			const requestedFresh = coerceBoolean(query.fresh);
			// A cross-site top-level navigation carries the admin's SameSite=Lax
			// cookie to this GET; the synchronous probes behind `?fresh=true` must
			// not run for it. A deliberate caller sends a custom header, which a
			// browser navigation cannot set.
			const navigated = request.headers.get("sec-fetch-mode") === "navigate";
			const explicitFresh = request.headers.get("x-health-fresh") === "true";
			const fresh = requestedFresh && isAdmin && (!navigated || explicitFresh);
			// The SDK documents that a non-admin's `?fresh=true` is ignored and the
			// cached answer returned; say so in the answer instead of leaving the
			// caller to believe the diagnostics are live.
			if (requestedFresh) set.headers["X-Health-Fresh"] = String(fresh);
			const checked = await healthService.check({ fresh });
			const result = isAdmin ? checked : withoutHostDetails(checked);
			if (result.status === "degraded") {
				return status(503, result);
			}

			return result;
		},
		{
			rateLimit: routeLimit("health", 60),
			query: t.Object({
				fresh: t.Optional(t.String()),
			}),
			response: {
				200: "health.response",
				429: "error.response",
				503: "health.response",
			},
			detail: {
				operationId: "getHealth",
				summary: "Check API health status and subsystem diagnostics",
				security: [],
				description:
					"Check API health status and subsystem diagnostics. Use ?fresh=true (admin only) to bypass the cache and run live probes; a browser navigation never runs them unless it sends X-Health-Fresh: true.",
			},
		},
	);
