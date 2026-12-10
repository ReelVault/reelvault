import { afterAll, beforeEach, expect, test } from "bun:test";
import { invalidateSessionCache } from "@/integrations/better-auth/better-auth.session-cache";
import { hasBody, routeKey, STREAMING_PATH, snippet } from "./route-authorization.helper";
import { installSessionStub, listApiRoutes, prepareSecuritySuite, sendWithin } from "./security.helper";

/**
 * Authorization for a signed-in caller: an ordinary user must never reach an administrator
 * route, and an ordinary read route must never crash the server.
 */

prepareSecuritySuite();

const sessionStub = installSessionStub();
afterAll(() => sessionStub.restore());
beforeEach(() => invalidateSessionCache());

test("administrator routes reject an ordinary signed-in user", async () => {
	const findings: string[] = [];
	const adminRoutes = listApiRoutes().filter((route) => route.template.startsWith("/v1/admin/"));

	for (const route of adminRoutes) {
		const response = await sendWithin(5000, route.method, route.path, { role: "user", ...(hasBody(route.method) ? { body: {} } : {}) });
		if (response === "timeout") {
			findings.push(`${routeKey(route)} as user: timed out`);
			continue;
		}
		// Validation runs before the admin guard, so a body-validation 400 is also a refusal; success never is.
		const refused = response.status === 403 || response.status === 400 || response.status === 429;
		if (!refused) findings.push(`${routeKey(route)} as user -> ${response.status} ${await snippet(response)}`);
	}

	expect(findings).toEqual([]);
});

test("ordinary read routes never crash for a signed-in user", async () => {
	const findings: string[] = [];
	const readRoutes = listApiRoutes().filter((route) => route.method === "GET" && !route.template.startsWith("/v1/admin/"));

	for (const route of readRoutes) {
		const response = await sendWithin(STREAMING_PATH.test(route.path) ? 1500 : 5000, route.method, route.path, { role: "user" });
		if (response === "timeout") {
			if (!STREAMING_PATH.test(route.path)) findings.push(`${routeKey(route)} as user: timed out`);
			continue;
		}
		// The health routes answer 503 by design while a subsystem is down; that is a report, not a crash.
		const reportedHealth = route.template.startsWith("/v1/health") && response.status === 503;
		if (response.status >= 500 && !reportedHealth)
			findings.push(`${routeKey(route)} as user -> ${response.status} ${await snippet(response)}`);
	}

	expect(findings).toEqual([]);
});
