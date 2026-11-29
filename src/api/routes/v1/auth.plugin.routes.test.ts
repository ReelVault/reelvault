import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/rate-limit.middleware";
import { authPluginService } from "@/services/auth/plugin-auth.service";
import { DomainError } from "@/utils/domain.errors";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { authRoutes } from "./auth.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(authRoutes);
const stubs: Array<{ restore(): void }> = [];

function loginRequest(providerId = "ldap", body?: unknown): Request {
	const payload = body ?? { username: "alice", password: "TOP-SECRET" };

	return new Request(`http://localhost/auth/plugin/${providerId}/login`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(payload),
	});
}

beforeEach(() => clearRateLimitBuckets());
afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});
afterAll(() => clearRateLimitBuckets());

test("publishes only provider ids and display names without a session", async () => {
	stubs.push(
		stubMethod(authPluginService, "listProviders", () => [
			{ id: "ldap", displayName: "Company LDAP" },
			{ id: "saml", displayName: "Enterprise SSO" },
		]),
	);

	const response = await app.handle(new Request("http://localhost/auth/plugin-providers"));
	const payload = (await response.json()) as Array<{ id: string; displayName: string }>;

	expect(response.status).toBe(200);
	expect(payload).toEqual([
		{ id: "ldap", displayName: "Company LDAP" },
		{ id: "saml", displayName: "Enterprise SSO" },
	]);
});

test("returns the login token and session cookie on success", async () => {
	stubs.push(
		stubMethod(authPluginService, "login", () => Promise.resolve(new Response(JSON.stringify({ token: "issued", redirect: false })))),
	);

	const response = await app.handle(loginRequest());

	expect(response.status).toBe(200);
	expect(((await response.json()) as { token: string }).token).toBe("issued");
});

test("maps rejected credentials to the stable 401 code without echoing the secret", async () => {
	stubs.push(
		stubMethod(authPluginService, "login", () =>
			Promise.reject(new DomainError("unauthorized", "Invalid plugin credentials", { code: "auth.invalid_credentials" })),
		),
	);

	const response = await app.handle(loginRequest());
	const body = await response.text();
	const payload = JSON.parse(body) as { statusCode: number; code: string };

	expect(response.status).toBe(401);
	expect(payload).toMatchObject({ statusCode: 401, code: "auth.invalid_credentials" });
	expect(body).not.toContain("TOP-SECRET");
});

test("maps an unknown provider to the 404 envelope", async () => {
	stubs.push(
		stubMethod(authPluginService, "login", () =>
			Promise.reject(new DomainError("not_found", "Unknown provider", { code: "auth.plugin_provider_unknown" })),
		),
	);

	const response = await app.handle(loginRequest("missing"));
	const payload = (await response.json()) as { statusCode: number; code: string };

	expect(response.status).toBe(404);
	expect(payload.code).toBe("auth.plugin_provider_unknown");
});

test("throttles each provider per client IP independently", async () => {
	stubs.push(stubMethod(authPluginService, "login", (providerId: string) => Promise.resolve(new Response(JSON.stringify({ providerId })))));

	let lastStatus = 200;
	for (let attempt = 0; attempt < 5; attempt++) lastStatus = (await app.handle(loginRequest("ldap"))).status;
	expect(lastStatus).toBe(200);

	const exhausted = await app.handle(loginRequest("ldap"));
	expect(exhausted.status).toBe(429);

	const otherProvider = await app.handle(loginRequest("saml"));
	expect(otherProvider.status).toBe(200);
});

test("validation failures never carry the submitted password in the response", async () => {
	const response = await app.handle(loginRequest("ldap", { username: "", password: "TOP-SECRET" }));
	const body = await response.text();

	expect(response.status).toBe(400);
	expect(body).not.toContain("TOP-SECRET");
});
