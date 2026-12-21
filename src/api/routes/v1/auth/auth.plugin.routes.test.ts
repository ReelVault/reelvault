import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { authPluginService } from "@/services/auth/plugin-auth/plugin-auth.service";
import { DomainError } from "@/utils/errors/domain.errors";
import { PLUGIN_AUTH_FLOW_COOKIE, pluginAuthFlowSignature } from "@/utils/http/plugin-auth-flow.utils";

import { stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { authRoutes } from "./auth.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(authRoutes);
const stubs: Array<{ restore(): void }> = [];

function loginRequest(providerId = "ldap", body?: unknown): Request {
	const payload = body ?? { username: "alice", password: "TOP-SECRET" };

	return new Request(`http://localhost/auth/providers/${providerId}/login`, {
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
			{ id: "ldap", displayName: "Company LDAP", methods: [{ id: "password", displayName: "Password", type: "password" }] },
			{ id: "saml", displayName: "Enterprise SSO", methods: [{ id: "login", displayName: "SSO", type: "redirect" }] },
		]),
	);

	const response = await app.handle(new Request("http://localhost/auth/providers"));
	const payload = (await response.json()) as Array<{
		id: string;
		displayName: string;
		methods: Array<{ id: string; displayName: string; type: string }>;
	}>;

	expect(response.status).toBe(200);
	expect(payload).toEqual([
		{
			id: "ldap",
			displayName: "Company LDAP",
			methods: [{ id: "password", displayName: "Password", type: "password" }],
		},
		{
			id: "saml",
			displayName: "Enterprise SSO",
			methods: [{ id: "login", displayName: "SSO", type: "redirect" }],
		},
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

test("discovery lists flow methods additively", async () => {
	stubs.push(
		stubMethod(authPluginService, "listProviders", () => [
			{
				id: "oidc",
				displayName: "Company SSO",
				methods: [
					{ id: "login", displayName: "SSO", type: "redirect" },
					{ id: "device", displayName: "Device code", type: "device" },
				],
			},
		]),
	);

	const response = await app.handle(new Request("http://localhost/auth/providers"));
	const payload = (await response.json()) as Array<{
		id: string;
		displayName: string;
		methods: Array<{ id: string; displayName: string; type: string }>;
	}>;

	expect(response.status).toBe(200);
	expect(payload).toEqual([
		{
			id: "oidc",
			displayName: "Company SSO",
			methods: [
				{ id: "login", displayName: "SSO", type: "redirect" },
				{ id: "device", displayName: "Device code", type: "device" },
			],
		},
	]);
});

function flowRequest(kind: "begin" | "complete", providerId: string, body: unknown): Request {
	return new Request(`http://localhost/auth/providers/${providerId}/${kind}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

test("begin returns the plugin challenge without leaking a session", async () => {
	stubs.push(
		stubMethod(authPluginService, "begin", () =>
			Promise.resolve({ type: "redirect", url: "https://idp.example.com/authorize", state: "host-state" }),
		),
	);

	const response = await app.handle(flowRequest("begin", "oidc", { methodId: "login" }));
	const payload = (await response.json()) as { type: string; url: string; state: string };

	expect(response.status).toBe(200);
	expect(payload).toEqual({ type: "redirect", url: "https://idp.example.com/authorize", state: "host-state" });
	const cookie = response.headers.get("set-cookie");
	expect(cookie).toContain(`${PLUGIN_AUTH_FLOW_COOKIE}=${pluginAuthFlowSignature("oidc", "host-state")}`);
	expect(cookie).toContain("HttpOnly");
	expect(cookie).toContain("SameSite=Lax");
	expect(cookie).toContain("Path=/v1/auth/providers");
});

test("the redirect callback sends the browser to the app root with state and code intact", async () => {
	const response = await app.handle(
		new Request("http://localhost/auth/providers/oidc/callback?state=host-state&code=SECRET-CODE&issuer=idp"),
	);

	expect(response.status).toBe(302);
	expect(response.headers.get("location")).toBe("http://localhost/?state=host-state&code=SECRET-CODE&issuer=idp");
});

test("complete returns only the host-issued login response", async () => {
	stubs.push(
		stubMethod(authPluginService, "complete", () =>
			Promise.resolve(new Response(JSON.stringify({ token: "issued", redirect: false }), { status: 200 })),
		),
	);

	const response = await app.handle(flowRequest("complete", "oidc", { methodId: "login", state: "host-state", code: "SECRET-CODE" }));
	const body = await response.text();

	expect(response.status).toBe(200);
	expect(JSON.parse(body)).toMatchObject({ token: "issued" });
	expect(body).not.toContain("SECRET-CODE");
});

test("maps flow failures to stable 4xx envelopes", async () => {
	stubs.push(
		stubMethod(authPluginService, "complete", () =>
			Promise.reject(new DomainError("validation", "Invalid state", { code: "auth.plugin_state_invalid" })),
		),
	);

	const response = await app.handle(flowRequest("complete", "oidc", { methodId: "login" }));
	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "auth.plugin_state_invalid" });
});

test("throttles begin and complete per provider", async () => {
	stubs.push(
		stubMethod(authPluginService, "begin", () =>
			Promise.resolve({ type: "device", deviceCode: "code", verificationUrl: "https://idp.example.com/verify", expiresIn: 60 }),
		),
	);
	stubs.push(
		stubMethod(authPluginService, "complete", () => Promise.resolve(new Response(JSON.stringify({ token: "issued" }), { status: 200 }))),
	);

	let lastStatus = 200;
	for (let attempt = 0; attempt < 10; attempt++)
		lastStatus = (await app.handle(flowRequest("begin", "oidc", { methodId: "login" }))).status;
	expect(lastStatus).toBe(200);
	expect((await app.handle(flowRequest("begin", "oidc", { methodId: "login" }))).status).toBe(429);
	expect((await app.handle(flowRequest("begin", "saml", { methodId: "login" }))).status).toBe(200);

	const completeBody = { methodId: "login", state: "host-state" };
	for (let attempt = 0; attempt < 5; attempt++) expect((await app.handle(flowRequest("complete", "oidc", completeBody))).status).toBe(200);
	expect((await app.handle(flowRequest("complete", "oidc", completeBody))).status).toBe(429);
	expect((await app.handle(flowRequest("complete", "saml", completeBody))).status).toBe(200);
});
