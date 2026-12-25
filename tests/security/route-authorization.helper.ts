import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";

import { type RouteEntry, sendWithin } from "./security.helper";

/** Shared bits of the route-authorization matrix, split over two files so neither runs long. */

export const routeKey = (route: RouteEntry) => `${route.method} ${route.template}`;

/** Long-lived responses (event streams, segment downloads) can legitimately outlast a probe. */
export const STREAMING_PATH = /\/(events|stream|segments?|hls)(\/|$)/;

export function hasBody(method: string): boolean {
	return !["GET", "HEAD", "OPTIONS"].includes(method);
}

export async function snippet(response: Response): Promise<string> {
	return (await response.text()).slice(0, 160).replaceAll(/\s+/g, " ");
}

/** Routes that answer without a session on purpose, with the only statuses they may return. */
export const PUBLIC_ROUTES: Record<string, { statuses: number[]; reason: string }> = {
	"GET /v1/server": { statuses: [200], reason: "public server state: version, contract version and health" },
	"GET /v1/server/capabilities": { statuses: [200], reason: "server capabilities shown on the sign-in and setup screens" },
	"GET /v1/announcement": { statuses: [200, 404], reason: "public banner; 404 while none is published" },
	"GET /v1/health/live": { statuses: [200], reason: "liveness probe" },
	"GET /v1/health/": { statuses: [200, 503], reason: "health summary; 503 while a subsystem is down" },
	"GET /v1/health/ready": { statuses: [200, 503], reason: "readiness probe" },
	"GET /v1/setup": { statuses: [200], reason: "first-run wizard asks whether setup is required; the next step is null-session safe" },
	"POST /v1/auth/logout": { statuses: [200], reason: "idempotent sign-out, clears cookies without a session" },
	"POST /v1/auth/quick-connect/initiate": { statuses: [200], reason: "device-code flow starts before sign-in" },
	"GET /v1/auth/providers": { statuses: [200], reason: "public list of enabled external sign-in options on the sign-in screen" },
	"GET /v1/auth/providers/:providerId/callback": {
		statuses: [302],
		reason: "provider redirect target forwards query parameters to the client, which finishes the flow through complete",
	},
	"GET /v1/images/:imageId": { statuses: [200, 404], reason: "poster and backdrop files are public by design (isImageAssetPath)" },
	"GET /v1/plugins/ui/:pluginId/*": { statuses: [200, 404], reason: "plugin UI bundles are static and secret-free (isPluginUiPath)" },
};

/**
 * What a rejected anonymous request may return. Anything else is a finding. 429 is not here: each
 * request below runs on a fresh budget, so a rate-limit answer would mask a real authorization gap.
 */
export const REJECTED_STATUSES = [400, 401, 403, 404, 405, 413, 422];

/** Probes every route in the slice anonymously and returns the findings. */
export async function anonymousAuthorizationFindings(routes: readonly RouteEntry[]): Promise<string[]> {
	const findings: string[] = [];
	for (const route of routes) {
		// A shared bucket from an earlier route must not turn this route's answer into a 429.
		clearRateLimitBuckets();
		const response = await sendWithin(5000, route.method, route.path, hasBody(route.method) ? { body: {} } : {});
		const key = routeKey(route);
		if (response === "timeout") {
			findings.push(`${key} anonymous: timed out`);
			continue;
		}
		const allowed = PUBLIC_ROUTES[key]?.statuses ?? REJECTED_STATUSES;
		if (!allowed.includes(response.status)) findings.push(`${key} anonymous -> ${response.status} ${await snippet(response)}`);
	}
	return findings;
}
