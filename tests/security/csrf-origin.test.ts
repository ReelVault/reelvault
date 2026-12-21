import { afterAll, expect, test } from "bun:test";

import { apiRouter } from "@/api/routes/api.routes";

import { installSessionStub, prepareSecuritySuite, send } from "./security.helper";

/**
 * State-changing auth routes must refuse a foreign Origin before any credential
 * check or side effect runs, including child quick-connect routes and the login
 * form-body path that an origin-less cross-site form could reach.
 */

prepareSecuritySuite();
const sessionStub = installSessionStub();
afterAll(() => sessionStub.restore());

const FOREIGN = { origin: "https://evil.example" };

const ORIGIN_GUARDED_ROUTES: ReadonlyArray<{ path: string; body?: unknown }> = [
	{ path: "/v1/auth/login", body: { email: "user@example.com", password: "password123" } },
	{ path: "/v1/auth/register", body: { email: "user@example.com", password: "password123", username: "user" } },
	{ path: "/v1/auth/quick-connect/initiate" },
	{ path: "/v1/auth/quick-connect/redeem", body: { code: "ABCD" } },
	{ path: "/v1/auth/two-factor/verify", body: { method: "totp", code: "123456" } },
	{ path: "/v1/auth/providers/oidc/begin", body: { methodId: "login" } },
];

test.each(ORIGIN_GUARDED_ROUTES)("POST $path refuses a foreign Origin before auth work", async ({ path, body }) => {
	const response = await send("POST", path, { body, headers: FOREIGN });

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ statusCode: 403, code: "auth.origin_denied" });
});

test("the setup admin route carries the auth origin guard hook", () => {
	const routes = (apiRouter as unknown as { routes: Array<{ method: string; path: string; hooks?: Record<string, unknown> }> }).routes;
	const route = routes.find((candidate) => candidate.method === "POST" && candidate.path === "/v1/setup");
	const hookGroups = Object.values(route?.hooks ?? {});
	const hooks = hookGroups.flatMap((group) => (Array.isArray(group) ? group : []));

	expect(
		hooks.some(
			(hook: unknown) =>
				typeof hook === "object" &&
				hook !== null &&
				"fn" in hook &&
				typeof hook.fn === "function" &&
				String(hook.fn).includes("assertAuthRequestOrigin"),
		),
	).toBe(true);
});

test("a form-encoded login without Origin is refused as login CSRF", async () => {
	const response = await send("POST", "/v1/auth/login", {
		rawBody: "email=user%40example.com&password=password123",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		omitOrigin: true,
	});

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ statusCode: 403, code: "auth.origin_denied" });
});

test("a cross-site fetch marker without Origin is refused", async () => {
	const response = await send("POST", "/v1/auth/login", {
		body: { email: "user@example.com", password: "password123" },
		headers: { "sec-fetch-site": "cross-site" },
		omitOrigin: true,
	});

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ statusCode: 403, code: "auth.origin_denied" });
});
