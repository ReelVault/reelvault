import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { PluginAuthProvider } from "@reelvault/sdk/plugin";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { pluginRegistry } from "@/plugins/lifecycle/plugin.registry";
import { pluginAuthProviderBus } from "@/system/extensions/plugin.auth-providers";
import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { insertUsers, selectAccounts, selectAdminAuditLogs, selectSessions } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../tests/helpers/wait.helper";
import { AuthPluginService } from "./plugin-auth.service";

const PLUGIN_ID = "org.example.plugin-auth";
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

function register(authenticate: PluginAuthProvider["authenticate"], id = "ldap"): void {
	pluginAuthProviderBus.register(PLUGIN_ID, { id, displayName: "Identity", authenticate });
}

function login(providerId = "ldap", username = "alice", password = "correct") {
	return service.login(providerId, { username, password }, new Request("http://localhost:3030/v1/auth/plugin/ldap/login"));
}

beforeEach(() => {
	issued.length = 0;
	service = new AuthPluginService(issueSession);
	stubs.push(stubMethod(pluginRegistry, "get", () => ({ state: "enabled" })));
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	pluginAuthProviderBus.offPlugin(PLUGIN_ID);
});

describe("plugin provider discovery", () => {
	test("lists only enabled providers with public fields", () => {
		register(async () => null);
		expect(service.listProviders()).toEqual([{ id: "ldap", displayName: "Identity" }]);

		stubs.push(stubMethod(pluginRegistry, "get", () => ({ state: "disabled" })));
		expect(service.listProviders()).toEqual([]);
	});
});

describe("plugin login", () => {
	test("issues the session, stores the identity mapping and audits a successful login", async () => {
		await seedUser("user-1", "alice@example.com");
		register(async () => ({ externalId: "ext-1", email: "alice@example.com" }));

		const response = await login();
		const body = (await response.json()) as { token: string; user: { id: string } };

		expect(response.status).toBe(200);
		expect(body).toMatchObject({ token: "issued-token.signature", user: { id: "user-1" } });
		expect(response.headers.get("set-cookie")).toContain("better-auth.session_token=issued-token.signature");
		expect(issued).toEqual([{ userId: "user-1" }]);
		expect(await selectSessions(client())).toEqual([]);

		expect(await selectAccounts(client())).toMatchObject([{ userId: "user-1", providerId: "plugin:ldap", accountId: "ext-1" }]);
		await waitFor(async () => (await selectAdminAuditLogs(client())).length === 1);
		expect(await selectAdminAuditLogs(client())).toMatchObject([
			{ action: "create", resourceType: "auth.plugin_login", resourceId: "user-1", actorUserId: "user-1" },
		]);
	});

	test("resolves a later login by external id when the provider omits the email", async () => {
		await seedUser("user-1", "alice@example.com");
		let withEmail = true;
		register(async () => (withEmail ? { externalId: "ext-1", email: "alice@example.com" } : { externalId: "ext-1" }));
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
		register(async () => ({ externalId: "ext-1", email: "alice@example.com" }));

		await expect(login()).rejects.toMatchObject({ category: "forbidden", code: "auth.user_banned" });
		expect(issued).toEqual([]);
	});

	test("refuses an account with two-factor authentication enabled", async () => {
		await seedUser("user-1", "alice@example.com", { twoFactorEnabled: true });
		register(async () => ({ externalId: "ext-1", email: "alice@example.com" }));

		await expect(login()).rejects.toMatchObject({ category: "forbidden", code: "auth.two_factor_required" });
		expect(issued).toEqual([]);
	});

	test("refuses a provider whose plugin was disabled", async () => {
		await seedUser("user-1", "alice@example.com");
		register(async () => ({ externalId: "ext-1", email: "alice@example.com" }));
		stubs.push(stubMethod(pluginRegistry, "get", () => ({ state: "disabled" })));

		await expect(login()).rejects.toMatchObject({ category: "not_found", code: "auth.plugin_provider_unknown" });
		expect(issued).toEqual([]);
	});

	test("never logs the submitted password", async () => {
		await seedUser("user-1", "alice@example.com");
		register(async () => null);
		const debug = stubMethod(service.logger, "debug", () => undefined);
		const warn = stubMethod(pluginAuthProviderBus.logger, "warn", () => undefined);
		stubs.push(debug, warn);

		await expect(login("ldap", "alice", "TOP-SECRET")).rejects.toMatchObject({ code: "auth.invalid_credentials" });
		expect(JSON.stringify([debug.calls, warn.calls])).not.toContain("TOP-SECRET");
		expect(await client().select({ id: schema.adminAuditLogs.id }).from(schema.adminAuditLogs)).toEqual([]);
	});
});
