import { afterEach, describe, expect, test } from "bun:test";
import type { PluginAuthProvider } from "@reelvault/sdk/plugin";
import { DomainError } from "@/utils/domain.errors";
import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { pluginAuthProviderBus } from "./plugin.auth-providers";

const PLUGIN_A = "org.example.identity-a";
const PLUGIN_B = "org.example.identity-b";

function provider(id: string, authenticate: PluginAuthProvider["authenticate"], displayName = "Identity"): PluginAuthProvider {
	return { id, displayName, authenticate };
}

const accept = async () => ({ externalId: "ext-1", email: "user@example.com" });

function failureCode(register: () => void): string | undefined {
	try {
		register();
	} catch (error) {
		return error instanceof DomainError ? error.code : undefined;
	}

	return undefined;
}

afterEach(() => {
	pluginAuthProviderBus.offPlugin(PLUGIN_A);
	pluginAuthProviderBus.offPlugin(PLUGIN_B);
});

describe("plugin auth provider registration", () => {
	test("refuses malformed providers and duplicate ids", () => {
		expect(failureCode(() => pluginAuthProviderBus.register(PLUGIN_A, provider("bad id", accept)))).toBe("plugin.auth_provider_id_invalid");
		expect(failureCode(() => pluginAuthProviderBus.register(PLUGIN_A, provider("ldap", accept, "")))).toBe(
			"plugin.auth_provider_name_invalid",
		);
		const noAuthenticate = provider("ldap", accept);
		Reflect.deleteProperty(noAuthenticate, "authenticate");
		expect(failureCode(() => pluginAuthProviderBus.register(PLUGIN_A, noAuthenticate))).toBe("plugin.auth_provider_authenticate_invalid");

		const unregister = pluginAuthProviderBus.register(PLUGIN_A, provider("ldap", accept));
		expect(failureCode(() => pluginAuthProviderBus.register(PLUGIN_B, provider("ldap", accept)))).toBe("plugin.auth_provider_duplicate");
		unregister();
		expect(pluginAuthProviderBus.list()).toEqual([]);
	});

	test("lists only public provider fields and drops a plugin's providers on unload", () => {
		pluginAuthProviderBus.register(PLUGIN_A, provider("ldap", accept, "Company LDAP"));
		pluginAuthProviderBus.register(PLUGIN_A, provider("oidc", accept));
		pluginAuthProviderBus.register(PLUGIN_B, provider("saml", accept));

		expect(pluginAuthProviderBus.list()).toEqual([
			{ pluginId: PLUGIN_A, id: "ldap", displayName: "Company LDAP" },
			{ pluginId: PLUGIN_A, id: "oidc", displayName: "Identity" },
			{ pluginId: PLUGIN_B, id: "saml", displayName: "Identity" },
		]);

		pluginAuthProviderBus.offPlugin(PLUGIN_A);
		expect(pluginAuthProviderBus.list()).toEqual([{ pluginId: PLUGIN_B, id: "saml", displayName: "Identity" }]);
	});
});

describe("plugin auth provider calls", () => {
	test("returns a validated result and rejects a malformed one", async () => {
		pluginAuthProviderBus.register(
			PLUGIN_A,
			provider("ldap", async () => ({ externalId: "  ext-1  ", email: " user@example.com ", username: "alice", displayName: "A" })),
		);
		pluginAuthProviderBus.register(
			PLUGIN_B,
			provider("saml", async () => ({ externalId: "" })),
		);

		await expect(pluginAuthProviderBus.authenticate("ldap", { username: "alice", password: "pw" }, 1000)).resolves.toEqual({
			externalId: "ext-1",
			email: "user@example.com",
			username: "alice",
			displayName: "A",
		});
		await expect(pluginAuthProviderBus.authenticate("saml", { username: "alice", password: "pw" }, 1000)).resolves.toBeNull();
		await expect(pluginAuthProviderBus.authenticate("missing", { username: "alice", password: "pw" }, 1000)).resolves.toBeNull();
	});

	test("time-boxes a hung provider without logging the submitted password", async () => {
		const warnings: unknown[][] = [];
		const warn = stubMethod(pluginAuthProviderBus.logger, "warn", (...args: never[]) => {
			warnings.push(args);

			return undefined;
		});
		try {
			pluginAuthProviderBus.register(
				PLUGIN_A,
				provider(
					"hang",
					() =>
						new Promise<never>(() => {
							// Never settles: the host must impose its own deadline.
						}),
				),
			);

			await expect(pluginAuthProviderBus.authenticate("hang", { username: "alice", password: "TOP-SECRET" }, 5)).resolves.toBeNull();
			expect(JSON.stringify(warnings)).toContain("hang");
			expect(JSON.stringify(warnings)).not.toContain("TOP-SECRET");
		} finally {
			warn.restore();
		}
	});

	test("fails closed when a provider throws", async () => {
		pluginAuthProviderBus.register(
			PLUGIN_A,
			provider("broken", () => {
				throw new Error("TOP-SECRET");
			}),
		);

		await expect(pluginAuthProviderBus.authenticate("broken", { username: "alice", password: "pw" }, 1000)).resolves.toBeNull();
	});

	test("stops waiting when the caller aborts", async () => {
		pluginAuthProviderBus.register(
			PLUGIN_A,
			provider(
				"hang",
				() =>
					new Promise<never>(() => {
						// Never settles: the host must impose its own deadline.
					}),
			),
		);
		const controller = new AbortController();
		controller.abort(new Error("client gone"));

		await expect(
			pluginAuthProviderBus.authenticate("hang", { username: "alice", password: "pw" }, 10_000, controller.signal),
		).rejects.toMatchObject({ message: "client gone" });
	});
});
