import { afterAll, beforeEach, expect, test } from "bun:test";

import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { invalidateSessionCache } from "@/integrations/better-auth/better-auth.session-cache";

import { hasBody, routeKey, snippet } from "./route-authorization.helper";
import { installSessionStub, listApiRoutes, prepareSecuritySuite, sendWithin } from "./security.helper";

/**
 * Anonymous authorization over every registered `/v1` route. The route table is
 * read from the router itself, so a route added later is covered without touching
 * this file. The public list below is the only exception and each entry says why.
 */

prepareSecuritySuite();

const sessionStub = installSessionStub();
afterAll(() => sessionStub.restore());
beforeEach(() => invalidateSessionCache());

/** Routes that answer without a session on purpose, with the only statuses they may return. */
const PUBLIC_ROUTES: Record<string, { statuses: number[]; reason: string }> = {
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
const REJECTED_STATUSES = [400, 401, 403, 404, 405, 413, 422];

test("every pinned public route still exists in the router", () => {
	const routes = new Set(listApiRoutes().map(routeKey));
	const stale = Object.keys(PUBLIC_ROUTES).filter((key) => !routes.has(key));

	expect(stale).toEqual([]);
});

test("every route rejects anonymous requests unless it is public on purpose", async () => {
	const findings: string[] = [];

	for (const route of listApiRoutes()) {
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

	expect(findings).toEqual([]);
});
