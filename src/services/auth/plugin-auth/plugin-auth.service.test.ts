import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { type PluginAuthClaims, type PluginAuthCompleteResult, type PluginAuthProvider, rejectPluginHook } from "@reelvault/sdk/plugin";
import { eq } from "drizzle-orm";

import { DAY } from "@/config/server/server.constants";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { pluginRegistry } from "@/plugins/lifecycle/plugin.registry";
import { pluginAuthProviderBus } from "@/system/extensions/plugin.auth-providers";
import { pluginHookBus } from "@/system/extensions/plugin.hooks";
import { PLUGIN_AUTH_FLOW_COOKIE, pluginAuthFlowKey, pluginAuthFlowSignature } from "@/utils/http/plugin-auth-flow.utils";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { insertUsers, selectAccounts, selectAdminAuditLogs, selectSessions, selectUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { AuthPluginService, type PluginCompleteInput } from "./plugin-auth.service";

const PLUGIN_ID = "org.example.plugin-auth";
const STATE_PATTERN = /^[A-Za-z0-9_-]{32}$/;
const { client } = useTestDatabase();

const issued: Array<{ userId: string }> = [];
const issueSession = (userId: string) => {
	issued.push({ userId });

	return Promise.resolve({
		signedToken: "issued-token.signature",
		cookies: ["better-auth.session_token=issued-token.signature; Path=/; HttpOnly"],
	});
};

let service: AuthPluginService;
const stubs: Array<{ restore(): void }> = [];
const hookUnsubscribers: Array<() => void> = [];

async function seedUser(id: string, email: string, extra: Record<string, unknown> = {}): Promise<void> {
	await insertUsers(client(), {
		id,
		email,
		name: "User",
		banned: false,
		twoFactorEnabled: false,
		emailVerified: true,
		...extra,
	});
}

function register(authenticate: NonNullable<PluginAuthProvider["authenticate"]>, id = "ldap"): void {
	pluginAuthProviderBus.register(PLUGIN_ID, { id, displayName: "Identity", authenticate });
}

function registerInteractive(provider: PluginAuthProvider, id = "oidc"): void {
	pluginAuthProviderBus.register(PLUGIN_ID, { ...provider, id });
}

function redirectProvider(mapClaims?: NonNullable<PluginAuthProvider["mapClaims"]>): PluginAuthProvider {
	return {
		id: "oidc",
		displayName: "OIDC",
		getMethods: () => [{ id: "login", displayName: "Single sign-on", type: "redirect" }],
		begin: async ({ state, redirectUri }) => ({
			type: "redirect",
			url: `https://idp.example.com/authorize?state=${state}&redirect=${encodeURIComponent(redirectUri)}`,
			state,
		}),
		complete: async () => ({ externalId: "ext-1", email: "alice@example.com", emailVerified: true }),
		...(mapClaims ? { mapClaims } : {}),
	};
}

function deviceProvider(expiresIn = 60, mapClaims?: NonNullable<PluginAuthProvider["mapClaims"]>): PluginAuthProvider {
	return {
		id: "oidc",
		displayName: "Device",
		getMethods: () => [{ id: "device", displayName: "Device code", type: "device" }],
		begin: async () => ({ type: "device", deviceCode: "device-code", verificationUrl: "https://idp.example.com/activate", expiresIn }),
		complete: async () => ({ externalId: "ext-1", email: "alice@example.com", emailVerified: true }),
		...(mapClaims ? { mapClaims } : {}),
	};
}

function login(providerId = "ldap", username = "alice", password = "correct") {
	return service.login(providerId, { username, password }, new Request("http://localhost:3030/v1/auth/providers/ldap/login"));
}

const flowCookies = new Map<string, string>();

async function begin(providerId = "oidc", methodId = "device") {
	const challenge = await service.begin(
		providerId,
		{ methodId },
		new Request(`http://localhost:3030/v1/auth/providers/${providerId}/begin`),
	);
	flowCookies.set(providerId, `${PLUGIN_AUTH_FLOW_COOKIE}=${pluginAuthFlowSignature(providerId, pluginAuthFlowKey(challenge))}`);

	return challenge;
}

async function complete(providerId: string, body: PluginCompleteInput, headers: Record<string, string> = {}) {
	const cookie = headers.cookie ?? flowCookies.get(providerId);

	return await service.complete(
		providerId,
		body,
		new Request(`http://localhost:3030/v1/auth/providers/${providerId}/complete`, {
			headers: { ...headers, ...(cookie ? { cookie } : {}) },
		}),
	);
}

beforeEach(() => {
	issued.length = 0;
	flowCookies.clear();
	service = new AuthPluginService(issueSession);
	stubs.push(stubMethod(pluginRegistry, "get", () => ({ state: "enabled" })));
});

afterEach(() => {
	for (const unsubscribe of hookUnsubscribers.splice(0)) unsubscribe();
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.clearRuntimeValues();
	pluginAuthProviderBus.offPlugin(PLUGIN_ID);
});

describe("plugin provider discovery", () => {
	test("lists only enabled providers with public fields and methods", () => {
		register(async () => null);
		registerInteractive(deviceProvider(), "oidc");

		expect(service.listProviders()).toEqual([
			{ id: "ldap", displayName: "Identity", methods: [{ id: "password", displayName: "Password", type: "password" }] },
			{ id: "oidc", displayName: "Device", methods: [{ id: "device", displayName: "Device code", type: "device" }] },
		]);

		stubs.push(stubMethod(pluginRegistry, "get", () => ({ state: "disabled" })));
		expect(service.listProviders()).toEqual([]);
	});
});

describe("plugin password login", () => {
	test("issues the session, stores the identity mapping and audits a successful login", async () => {
		await seedUser("user-1", "alice@example.com");
		register(async () => ({ externalId: "ext-1", email: "alice@example.com", emailVerified: true }));

		const response = await login();
		const body = (await response.json()) as { token: string; user: { id: string } };

		expect(response.status).toBe(200);
		expect(body).toMatchObject({ token: "issued-token.signature", user: { id: "user-1" } });
		expect(response.headers.get("set-cookie")).toContain("better-auth.session_token=issued-token.signature");
		expect(issued).toEqual([{ userId: "user-1" }]);
		expect(await selectSessions(client())).toEqual([]);

		expect(await selectAccounts(client())).toMatchObject([{ userId: "user-1", providerId: "plugin:ldap", accountId: "ext-1" }]);
		await waitFor(async () => (await selectAdminAuditLogs(client())).length === 1);
		const logs = await selectAdminAuditLogs(client());
		expect(logs).toMatchObject([{ action: "create", resourceType: "auth.plugin_login", resourceId: "user-1", actorUserId: "user-1" }]);
		expect(JSON.parse(logs[0]?.afterJson ?? "{}")).toMatchObject({ providerId: "ldap", methodId: "password", outcome: "success" });
	});

	test("resolves a later login by external id when the provider omits the email", async () => {
		await seedUser("user-1", "alice@example.com");
		let withEmail = true;
		register(async () => (withEmail ? { externalId: "ext-1", email: "alice@example.com", emailVerified: true } : { externalId: "ext-1" }));
		await login();
		withEmail = false;

		const response = await login("ldap", "alice", "other");
		const body = (await response.json()) as { user: { id: string } };

		expect(response.status).toBe(200);
		expect(body.user.id).toBe("user-1");
	});

	test("returns a stable credential error when the provider rejects the credentials", async () => {
		await seedUser("user-1", "alice@example.com");
		register(async () => null);

		await expect(login("ldap", "alice", "TOP-SECRET")).rejects.toMatchObject({
			category: "unauthorized",
			code: "auth.invalid_credentials",
		});
		expect(issued).toEqual([]);
	});

	test("refuses an identity with no local account", async () => {
		register(async () => ({ externalId: "unknown-ext", email: "nobody@example.com" }));

		await expect(login()).rejects.toMatchObject({ category: "unauthorized", code: "auth.plugin_user_unknown" });
		expect(issued).toEqual([]);
	});

	test("refuses a blocked account", async () => {
		await seedUser("user-1", "alice@example.com", { banned: true });
		register(async () => ({ externalId: "ext-1", email: "alice@example.com", emailVerified: true }));

		await expect(login()).rejects.toMatchObject({ category: "forbidden", code: "auth.user_banned" });
		expect(issued).toEqual([]);
	});

	test("refuses an account with two-factor authentication enabled", async () => {
		await seedUser("user-1", "alice@example.com", { twoFactorEnabled: true });
		register(async () => ({ externalId: "ext-1", email: "alice@example.com", emailVerified: true }));

		await expect(login()).rejects.toMatchObject({ category: "forbidden", code: "auth.two_factor_required" });
		expect(issued).toEqual([]);
	});

	test("refuses a provider whose plugin was disabled", async () => {
		await seedUser("user-1", "alice@example.com");
		register(async () => ({ externalId: "ext-1", email: "alice@example.com", emailVerified: true }));
		stubs.push(stubMethod(pluginRegistry, "get", () => ({ state: "disabled" })));

		await expect(login()).rejects.toMatchObject({ category: "not_found", code: "auth.plugin_provider_unknown" });
		expect(issued).toEqual([]);
	});

	test("never logs the submitted password, but audits the failure without it", async () => {
		await seedUser("user-1", "alice@example.com");
		register(async () => null);
		const debug = stubMethod(service.logger, "debug", () => undefined);
		const warn = stubMethod(pluginAuthProviderBus.logger, "warn", () => undefined);
		stubs.push(debug, warn);

		await expect(login("ldap", "alice", "TOP-SECRET")).rejects.toMatchObject({ code: "auth.invalid_credentials" });
		expect(JSON.stringify([debug.calls, warn.calls])).not.toContain("TOP-SECRET");
		await waitFor(async () => (await selectAdminAuditLogs(client())).length === 1);
		const logs = JSON.stringify(await selectAdminAuditLogs(client()));
		expect(logs).toContain("auth.invalid_credentials");
		expect(logs).not.toContain("TOP-SECRET");
	});
});

describe("plugin login hook", () => {
	test("passes the stamped client address to the login hook before a plugin session is issued", async () => {
		await seedUser("user-1", "alice@example.com");
		register(async () => ({ externalId: "ext-1", email: "alice@example.com", emailVerified: true }));
		const seen: Array<{ userId: string; email: string; ip: string | null; method: string }> = [];
		hookUnsubscribers.push(
			pluginHookBus.register("org.example.login-hook", "beforeUserLogin", ({ candidate }) => {
				seen.push({ userId: candidate.userId, email: candidate.email, ip: candidate.ip, method: candidate.method });
				return undefined;
			}),
		);
		const request = new Request("http://localhost:3030/v1/auth/providers/ldap/login", {
			headers: { "x-reelvault-client-ip": "192.0.2.10" },
		});

		const response = await service.login("ldap", { username: "alice", password: "correct" }, request);

		expect(response.status).toBe(200);
		expect(seen).toEqual([{ userId: "user-1", email: "alice@example.com", ip: "192.0.2.10", method: "plugin" }]);
		expect(issued).toEqual([{ userId: "user-1" }]);
	});

	test("refuses a plugin login the login hook rejects before a session is issued", async () => {
		await seedUser("user-1", "alice@example.com");
		register(async () => ({ externalId: "ext-1", email: "alice@example.com", emailVerified: true }));
		hookUnsubscribers.push(
			pluginHookBus.register("org.example.login-hook", "beforeUserLogin", () => {
				rejectPluginHook("sign-in outside allowed hours");
			}),
		);
		const request = new Request("http://localhost:3030/v1/auth/providers/ldap/login", {
			headers: { "x-reelvault-client-ip": "192.0.2.10" },
		});

		await expect(service.login("ldap", { username: "alice", password: "correct" }, request)).rejects.toMatchObject({
			category: "forbidden",
			code: "plugin.hook_rejected",
			params: { hook: "beforeUserLogin", plugin: "org.example.login-hook" },
		});
		expect(issued).toEqual([]);
		expect(await selectAccounts(client())).toEqual([]);
	});
});

describe("plugin login two-factor policy", () => {
	const OLD_ACCOUNT = new Date("2020-01-01T00:00:00.000Z");

	function useMode(mode: "off" | "admins" | "all"): void {
		systemSettingsStore.setRuntimeValue("auth.enforceTwoFactor", false);
		systemSettingsStore.setRuntimeValue("auth.twoFactorMode", mode);
	}

	test("mode admins refuses administrators and allows ordinary users", async () => {
		useMode("admins");
		await seedUser("user-1", "alice@example.com", { createdAt: OLD_ACCOUNT });
		register(async () => ({ externalId: "ext-1", email: "alice@example.com", emailVerified: true }));

		expect((await login()).status).toBe(200);
		await client().update(schema.users).set({ role: "admin" }).where(eq(schema.users.id, "user-1"));

		await expect(login()).rejects.toMatchObject({ category: "forbidden", code: "auth.two_factor_required" });
		expect(issued).toEqual([{ userId: "user-1" }]);
	});

	test("mode all refuses accounts past the enrollment grace", async () => {
		useMode("all");
		systemSettingsStore.setRuntimeValue("auth.twoFactorEnrollmentGraceDays", 2);
		await seedUser("user-1", "alice@example.com", { createdAt: OLD_ACCOUNT });
		register(async () => ({ externalId: "ext-1", email: "alice@example.com", emailVerified: true }));

		await expect(login()).rejects.toMatchObject({ category: "forbidden", code: "auth.two_factor_required" });
		expect(issued).toEqual([]);
	});

	test("a newly created account can use plugin login during the grace", async () => {
		useMode("all");
		systemSettingsStore.setRuntimeValue("auth.twoFactorEnrollmentGraceDays", 2);
		await seedUser("user-1", "alice@example.com", { createdAt: new Date(Date.now() - DAY) });
		register(async () => ({ externalId: "ext-1", email: "alice@example.com", emailVerified: true }));

		expect((await login()).status).toBe(200);
		expect(issued).toEqual([{ userId: "user-1" }]);
	});

	test("claims cannot promote an account to an exempt admin in a redirect flow", async () => {
		useMode("admins");
		systemSettingsStore.setRuntimeValue("auth.pluginRoleClaims", true);
		await seedUser("user-1", "alice@example.com", { createdAt: OLD_ACCOUNT });
		registerInteractive(
			redirectProvider(() => ({
				role: "admin",
				email: "alice@example.com",
			})),
		);

		const challenge = await begin("oidc", "login");
		if (challenge.type !== "redirect") throw new Error("expected a redirect challenge");
		await expect(complete("oidc", { methodId: "login", state: challenge.state })).rejects.toMatchObject({
			category: "forbidden",
			code: "auth.two_factor_required",
		});
		expect(issued).toEqual([]);
		expect(await selectUsers(client())).toMatchObject([{ id: "user-1", role: "user" }]);
	});
});

describe("plugin redirect flow", () => {
	test("begin returns the host-bound challenge and complete maps identity into a session", async () => {
		systemSettingsStore.setRuntimeValue("auth.pluginRoleClaims", true);
		await seedUser("user-1", "alice@example.com");
		const claims: NonNullable<PluginAuthProvider["mapClaims"]> = () => ({
			role: "admin",
			displayName: "Mapped Name",
			email: "alice@example.com",
			groups: ["team-a", "team-b"],
		});
		registerInteractive(redirectProvider(claims));

		const challenge = await begin("oidc", "login");
		expect(challenge.type).toBe("redirect");
		if (challenge.type !== "redirect") throw new Error("expected a redirect challenge");
		expect(challenge.state).toMatch(STATE_PATTERN);
		expect(challenge.url).toContain(challenge.state);

		const response = await complete("oidc", { methodId: "login", state: challenge.state, code: "auth-code" });
		const body = (await response.json()) as { token: string; user: { id: string; name: string; role: string } };

		expect(response.status).toBe(200);
		expect(body).toMatchObject({ token: "issued-token.signature", user: { id: "user-1", name: "Mapped Name", role: "admin" } });
		expect(issued).toEqual([{ userId: "user-1" }]);
		expect(await selectAccounts(client())).toMatchObject([{ userId: "user-1", providerId: "plugin:oidc", accountId: "ext-1" }]);
		expect(await selectUsers(client())).toMatchObject([{ id: "user-1", name: "Mapped Name", role: "admin" }]);

		await waitFor(async () => (await selectAdminAuditLogs(client())).length === 1);
		const logs = await selectAdminAuditLogs(client());
		expect(JSON.parse(logs[0]?.afterJson ?? "{}")).toMatchObject({
			providerId: "oidc",
			methodId: "login",
			outcome: "success",
			role: "admin",
			groups: ["team-a", "team-b"],
		});
	});

	test("defaults to the user role when no claims are mapped", async () => {
		await seedUser("user-1", "alice@example.com");
		registerInteractive(redirectProvider());

		const challenge = await begin("oidc", "login");
		if (challenge.type !== "redirect") throw new Error("expected a redirect challenge");
		const response = await complete("oidc", { methodId: "login", state: challenge.state });
		const body = (await response.json()) as { user: { role: string } };

		expect(body.user.role).toBe("user");
		expect(await selectUsers(client())).toMatchObject([{ id: "user-1", role: "user" }]);
	});
});

describe("plugin redirect target trust", () => {
	test("refuses begin when the supplied redirect target is an untrusted off-site origin", async () => {
		registerInteractive(redirectProvider());
		const request = new Request("http://localhost:3030/v1/auth/providers/oidc/begin", { headers: { origin: "https://evil.example" } });

		await expect(service.begin("oidc", { methodId: "login", redirectUri: "https://evil.example/collect" }, request)).rejects.toMatchObject({
			category: "validation",
			code: "auth.plugin_redirect_uri_invalid",
		});
	});

	test("refuses begin when Host and Origin agree on an unconfigured public name", async () => {
		registerInteractive(redirectProvider());
		const request = new Request("http://evil.example:3030/v1/auth/providers/oidc/begin", { headers: { origin: "https://evil.example" } });

		await expect(service.begin("oidc", { methodId: "login", redirectUri: "https://evil.example/collect" }, request)).rejects.toMatchObject({
			category: "validation",
			code: "auth.plugin_redirect_uri_invalid",
		});
	});

	test("hands the provider a host-built callback on the trusted supplied origin", async () => {
		registerInteractive(redirectProvider());
		const request = new Request("http://localhost:3030/v1/auth/providers/oidc/begin", { headers: { origin: "http://localhost:3000" } });

		const challenge = await service.begin("oidc", { methodId: "login", redirectUri: "http://localhost:3000/login/callback" }, request);
		if (challenge.type !== "redirect") throw new Error("expected a redirect challenge");

		expect(new URL(challenge.url).searchParams.get("redirect")).toBe("http://localhost:3000/v1/auth/providers/oidc/callback");
	});

	test("hands the provider a host-built callback on a trusted LAN origin", async () => {
		systemSettingsStore.setRuntimeValue("network.trustLocalNetworks", true);
		registerInteractive(redirectProvider());
		const request = new Request("http://192.168.1.20:3030/v1/auth/providers/oidc/begin", {
			headers: { origin: "http://192.168.1.20:3000" },
		});

		const challenge = await service.begin(
			"oidc",
			{ methodId: "login", redirectUri: "http://192.168.1.20:3000/v1/auth/providers/oidc/callback" },
			request,
		);
		if (challenge.type !== "redirect") throw new Error("expected a redirect challenge");

		expect(new URL(challenge.url).searchParams.get("redirect")).toBe("http://192.168.1.20:3000/v1/auth/providers/oidc/callback");
	});

	test("refuses completion whose redirect target differs from begin and accepts the begin target", async () => {
		await seedUser("user-1", "alice@example.com");
		registerInteractive(redirectProvider());
		const beginRequest = new Request("http://localhost:3030/v1/auth/providers/oidc/begin", {
			headers: { origin: "http://localhost:3000" },
		});
		const challenge = await service.begin("oidc", { methodId: "login", redirectUri: "http://localhost:3000/login/callback" }, beginRequest);
		if (challenge.type !== "redirect") throw new Error("expected a redirect challenge");
		flowCookies.set("oidc", `${PLUGIN_AUTH_FLOW_COOKIE}=${pluginAuthFlowSignature("oidc", pluginAuthFlowKey(challenge))}`);

		await expect(
			complete("oidc", { methodId: "login", state: challenge.state, redirectUri: "https://evil.example/collect" }),
		).rejects.toMatchObject({ category: "validation", code: "auth.plugin_redirect_uri_invalid" });
		expect(issued).toEqual([]);

		const response = await complete("oidc", {
			methodId: "login",
			state: challenge.state,
			redirectUri: "http://localhost:3000/v1/auth/providers/oidc/callback",
		});

		expect(response.status).toBe(200);
		expect(issued).toEqual([{ userId: "user-1" }]);
	});

	test("refuses a redirect completion arriving from another origin than the redirect target", async () => {
		await seedUser("user-1", "alice@example.com");
		registerInteractive(redirectProvider());
		const challenge = await begin("oidc", "login");
		if (challenge.type !== "redirect") throw new Error("expected a redirect challenge");
		const request = new Request("http://localhost:3030/v1/auth/providers/oidc/complete", {
			headers: { origin: "http://127.0.0.1:3030", cookie: flowCookies.get("oidc") ?? "" },
		});

		await expect(service.complete("oidc", { methodId: "login", state: challenge.state }, request)).rejects.toMatchObject({
			category: "validation",
			code: "auth.plugin_redirect_uri_invalid",
		});
		expect(issued).toEqual([]);
	});

	test("issues a device-flow session when completion arrives from another origin than begin", async () => {
		await seedUser("user-1", "alice@example.com");
		registerInteractive(deviceProvider());
		await begin();
		const request = new Request("http://localhost:3030/v1/auth/providers/oidc/complete", {
			headers: { origin: "http://127.0.0.1:3030", cookie: flowCookies.get("oidc") ?? "" },
		});

		const response = await service.complete("oidc", { methodId: "device", deviceCode: "device-code" }, request);

		expect(response.status).toBe(200);
		expect(issued).toEqual([{ userId: "user-1" }]);
	});
});

describe("plugin redirect flow failures", () => {
	test("rejects an invalid, replayed or expired state without issuing a session", async () => {
		await seedUser("user-1", "alice@example.com");
		registerInteractive(redirectProvider());
		const challenge = await begin("oidc", "login");
		if (challenge.type !== "redirect") throw new Error("expected a redirect challenge");

		await expect(complete("oidc", { methodId: "login", state: "forged" })).rejects.toMatchObject({ code: "auth.plugin_state_invalid" });
		const response = await complete("oidc", { methodId: "login", state: challenge.state });
		expect(response.status).toBe(200);
		await expect(complete("oidc", { methodId: "login", state: challenge.state })).rejects.toMatchObject({
			code: "auth.plugin_state_invalid",
		});
		expect(issued).toEqual([{ userId: "user-1" }]);

		const now = stubMethod(Date, "now", () => 1_000_000);
		stubs.push(now);
		const next = await begin("oidc", "login");
		if (next.type !== "redirect") throw new Error("expected a redirect challenge");
		now.restore();
		stubs.push(stubMethod(Date, "now", () => 1_000_000 + 61_000));
		await expect(complete("oidc", { methodId: "login", state: next.state })).rejects.toMatchObject({ code: "auth.plugin_state_expired" });
		expect(issued).toEqual([{ userId: "user-1" }]);
	});

	test("a state issued for one provider cannot complete another", async () => {
		await seedUser("user-1", "alice@example.com");
		registerInteractive(redirectProvider());
		registerInteractive(redirectProvider(), "saml");

		const challenge = await begin("oidc", "login");
		if (challenge.type !== "redirect") throw new Error("expected a redirect challenge");
		await expect(complete("saml", { methodId: "login", state: challenge.state })).rejects.toMatchObject({
			code: "auth.plugin_state_invalid",
		});
		expect(issued).toEqual([]);
	});

	test("fails closed when the provider cannot prove an identity", async () => {
		await seedUser("user-1", "alice@example.com");
		registerInteractive(redirectProvider());
		const challenge = await begin("oidc", "login");
		if (challenge.type !== "redirect") throw new Error("expected a redirect challenge");

		const completeStub = stubMethod(pluginAuthProviderBus, "complete", () => Promise.resolve(null));
		stubs.push(completeStub);
		await expect(complete("oidc", { methodId: "login", state: challenge.state })).rejects.toMatchObject({
			code: "auth.plugin_identity_unverified",
		});
		expect(issued).toEqual([]);
		await waitFor(async () => (await selectAdminAuditLogs(client())).length === 1);
		const logs = await selectAdminAuditLogs(client());
		expect(JSON.parse(logs[0]?.afterJson ?? "{}")).toMatchObject({
			providerId: "oidc",
			methodId: "login",
			outcome: "failure",
			code: "auth.plugin_identity_unverified",
		});
	});

	test("a plugin cannot mint its own token", async () => {
		await seedUser("user-1", "alice@example.com");
		const provider = redirectProvider();
		const original: NonNullable<PluginAuthProvider["complete"]> = provider.complete ?? (async () => ({ externalId: "ext-1" }));
		provider.complete = async (input) => {
			const result = await original(input);
			if (!result) throw new Error("expected the base provider to prove an identity");
			const tampered: PluginAuthCompleteResult = Object.assign({ ...result }, { token: "plugin-minted" });

			return tampered;
		};
		registerInteractive(provider);

		const challenge = await begin("oidc", "login");
		if (challenge.type !== "redirect") throw new Error("expected a redirect challenge");
		const response = await complete("oidc", { methodId: "login", state: challenge.state });
		const body = (await response.json()) as { token: string };

		expect(body.token).toBe("issued-token.signature");
		expect(JSON.stringify(body)).not.toContain("plugin-minted");
	});
});

describe("plugin flow browser binding", () => {
	test("refuses completion without the browser-bound flow cookie and keeps the challenge available", async () => {
		await seedUser("user-1", "alice@example.com");
		registerInteractive(redirectProvider());
		const challenge = await begin("oidc", "login");
		if (challenge.type !== "redirect") throw new Error("expected a redirect challenge");

		const request = new Request("http://localhost:3030/v1/auth/providers/oidc/complete", {
			headers: { "content-type": "application/json" },
		});
		await expect(service.complete("oidc", { methodId: "login", state: challenge.state }, request)).rejects.toMatchObject({
			category: "validation",
			code: "auth.plugin_state_invalid",
		});
		expect(issued).toEqual([]);

		const response = await complete("oidc", { methodId: "login", state: challenge.state });

		expect(response.status).toBe(200);
		expect(issued).toEqual([{ userId: "user-1" }]);
	});

	test("refuses a flow cookie minted for another challenge", async () => {
		await seedUser("user-1", "alice@example.com");
		registerInteractive(redirectProvider());
		const challenge = await begin("oidc", "login");
		if (challenge.type !== "redirect") throw new Error("expected a redirect challenge");
		const wrongCookie = `${PLUGIN_AUTH_FLOW_COOKIE}=${pluginAuthFlowSignature("oidc", "another-challenge")}`;

		await expect(complete("oidc", { methodId: "login", state: challenge.state }, { cookie: wrongCookie })).rejects.toMatchObject({
			category: "validation",
			code: "auth.plugin_state_invalid",
		});
		expect(issued).toEqual([]);
	});

	test("refuses a device-flow completion without the browser-bound flow cookie", async () => {
		await seedUser("user-1", "alice@example.com");
		registerInteractive(deviceProvider());
		await begin();
		flowCookies.clear();

		await expect(complete("oidc", { methodId: "device", deviceCode: "device-code" })).rejects.toMatchObject({
			category: "validation",
			code: "auth.plugin_device_code_invalid",
		});
		expect(issued).toEqual([]);
	});
});

describe("plugin device flow", () => {
	test("begin returns a device code and complete issues a session", async () => {
		await seedUser("user-1", "alice@example.com");
		registerInteractive(deviceProvider());

		const challenge = await begin();
		expect(challenge).toEqual({
			type: "device",
			deviceCode: "device-code",
			verificationUrl: "https://idp.example.com/activate",
			expiresIn: 60,
		});
		const response = await complete("oidc", { methodId: "device", deviceCode: "device-code" });
		const body = (await response.json()) as { token: string; user: { id: string } };

		expect(response.status).toBe(200);
		expect(body.user.id).toBe("user-1");
		expect(issued).toEqual([{ userId: "user-1" }]);
	});

	test("refuses an unknown or expired device code", async () => {
		await seedUser("user-1", "alice@example.com");
		registerInteractive(deviceProvider());

		await expect(complete("oidc", { methodId: "device", deviceCode: "unknown" })).rejects.toMatchObject({
			code: "auth.plugin_device_code_invalid",
		});

		const now = stubMethod(Date, "now", () => 1_000_000);
		stubs.push(now);
		await begin();
		now.restore();
		stubs.push(stubMethod(Date, "now", () => 1_000_000 + 61_000));
		await expect(complete("oidc", { methodId: "device", deviceCode: "device-code" })).rejects.toMatchObject({
			code: "auth.plugin_device_code_expired",
		});
		expect(issued).toEqual([]);
	});
});

describe("plugin flow availability and plugin failure", () => {
	test("refuses a missing method or a flow the provider does not implement", async () => {
		register(async () => null, "ldap");

		await expect(begin("ldap", "password")).rejects.toMatchObject({ code: "auth.plugin_flow_unavailable" });
		await expect(begin("ldap", "missing")).rejects.toMatchObject({ code: "auth.plugin_method_unknown" });
		await expect(complete("ldap", { methodId: "password" })).rejects.toMatchObject({ code: "auth.plugin_flow_unavailable" });
		await expect(begin("missing")).rejects.toMatchObject({ code: "auth.plugin_provider_unknown" });
		expect(issued).toEqual([]);
	});

	test("fails closed when begin returns no challenge", async () => {
		registerInteractive(deviceProvider());
		stubs.push(stubMethod(pluginAuthProviderBus, "begin", () => Promise.resolve(null)));

		await expect(begin()).rejects.toMatchObject({ code: "auth.plugin_begin_failed" });
		expect(issued).toEqual([]);
	});

	test("claims with an unsupported role are ignored rather than trusted", async () => {
		await seedUser("user-1", "alice@example.com");
		const mapClaims: NonNullable<PluginAuthProvider["mapClaims"]> = () => ({ role: "root" }) as unknown as PluginAuthClaims;
		registerInteractive(redirectProvider(mapClaims));

		const challenge = await begin("oidc", "login");
		if (challenge.type !== "redirect") throw new Error("expected a redirect challenge");
		const response = await complete("oidc", { methodId: "login", state: challenge.state });
		const body = (await response.json()) as { user: { role: string } };

		expect(body.user.role).toBe("user");
		expect((await selectUsers(client()))[0]?.role).toBe("user");
	});

	test("keeps raw claims out of logs and responses", async () => {
		await seedUser("user-1", "alice@example.com");
		const provider = deviceProvider();
		const original: NonNullable<PluginAuthProvider["complete"]> = provider.complete ?? (async () => ({ externalId: "ext-1" }));
		provider.complete = async (input) => ({
			...((await original(input)) ?? { externalId: "ext-1" }),
			claims: { access_token: "RAW-SECRET" },
		});
		const debug = stubMethod(service.logger, "debug", () => undefined);
		const warn = stubMethod(pluginAuthProviderBus.logger, "warn", () => undefined);
		stubs.push(debug, warn);
		registerInteractive(provider);

		await begin();
		const response = await complete("oidc", { methodId: "device", deviceCode: "device-code" });
		const body = await response.text();

		expect(body).not.toContain("RAW-SECRET");
		expect(JSON.stringify([debug.calls, warn.calls])).not.toContain("RAW-SECRET");
		expect(JSON.stringify(await selectAdminAuditLogs(client()))).not.toContain("RAW-SECRET");
	});
});

describe("plugin identity e-mail and role claims", () => {
	test("an unverified e-mail does not link the identity to the account with that address", async () => {
		await seedUser("user-1", "alice@example.com");
		register(async () => ({ externalId: "ext-9", email: "alice@example.com" }));

		await expect(login()).rejects.toMatchObject({ category: "unauthorized", code: "auth.plugin_user_unknown" });
		expect(issued).toEqual([]);
		expect(await selectAccounts(client())).toEqual([]);
	});

	test("a verified e-mail links the identity to the account with that address", async () => {
		await seedUser("user-1", "alice@example.com");
		register(async () => ({ externalId: "ext-9", email: "alice@example.com", emailVerified: true }));

		const response = await login();
		const body = (await response.json()) as { user: { id: string } };

		expect(response.status).toBe(200);
		expect(body.user.id).toBe("user-1");
		expect(await selectAccounts(client())).toMatchObject([{ userId: "user-1", providerId: "plugin:ldap", accountId: "ext-9" }]);
	});

	test("ignores a role claim that promotes to administrator while the opt-in is off", async () => {
		await seedUser("user-1", "alice@example.com");
		registerInteractive(redirectProvider(() => ({ role: "admin" })));

		const challenge = await begin("oidc", "login");
		if (challenge.type !== "redirect") throw new Error("expected a redirect challenge");
		const response = await complete("oidc", { methodId: "login", state: challenge.state });
		const body = (await response.json()) as { user: { role: string } };

		expect(body.user.role).toBe("user");
		expect(await selectUsers(client())).toMatchObject([{ id: "user-1", role: "user" }]);
	});

	test("promotes to administrator on a role claim once the administrator opts in", async () => {
		systemSettingsStore.setRuntimeValue("auth.pluginRoleClaims", true);
		await seedUser("user-1", "alice@example.com");
		registerInteractive(redirectProvider(() => ({ role: "admin" })));

		const challenge = await begin("oidc", "login");
		if (challenge.type !== "redirect") throw new Error("expected a redirect challenge");
		const response = await complete("oidc", { methodId: "login", state: challenge.state });
		const body = (await response.json()) as { user: { role: string } };

		expect(body.user.role).toBe("admin");
		expect(await selectUsers(client())).toMatchObject([{ id: "user-1", role: "admin" }]);
	});
});
