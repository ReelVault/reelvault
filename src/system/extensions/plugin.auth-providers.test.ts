import { afterEach, describe, expect, test } from "bun:test";

import type {
	PluginAuthBeginResult,
	PluginAuthClaims,
	PluginAuthCompleteResult,
	PluginAuthMethod,
	PluginAuthProvider,
} from "@reelvault/sdk/plugin";

import {
	currentPluginRequestContext,
	type PluginRequestContext,
	runWithPluginRequestContext,
} from "@/plugins/lifecycle/host/plugin-request-context.store";
import { DomainError } from "@/utils/errors/domain.errors";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { pluginAuthProviderBus } from "./plugin.auth-providers";

const PLUGIN_A = "org.example.identity-a";
const PLUGIN_B = "org.example.identity-b";

const PASSWORD_METHOD: PluginAuthMethod = { id: "password", displayName: "Password", type: "password" };
const DEVICES: PluginAuthMethod[] = [{ id: "device", displayName: "Device code", type: "device" }];
const UNSAFE_URL = "ftp://idp.example.com/authorize";

function passwordProvider(
	id: string,
	authenticate: NonNullable<PluginAuthProvider["authenticate"]>,
	displayName = "Identity",
): PluginAuthProvider {
	return { id, displayName, authenticate };
}

function interactiveProvider(
	id: string,
	begin: NonNullable<PluginAuthProvider["begin"]>,
	complete: NonNullable<PluginAuthProvider["complete"]>,
	extra: Partial<PluginAuthProvider> = {},
): PluginAuthProvider {
	return {
		id,
		displayName: "Interactive",
		begin,
		complete,
		getMethods: () => DEVICES,
		...extra,
	};
}

const accept = async () => ({ externalId: "ext-1", email: "user@example.com" });
const deviceChallenge = async (): Promise<PluginAuthBeginResult> => ({
	type: "device",
	deviceCode: "device-1",
	verificationUrl: "https://idp.example.com/activate",
	expiresIn: 42,
});
const prove = async (): Promise<PluginAuthCompleteResult> => ({ externalId: "ext-1", email: "user@example.com" });

function failureCode(register: () => void): string | undefined {
	try {
		register();
	} catch (error) {
		return error instanceof DomainError ? error.code : undefined;
	}

	return undefined;
}

function registrationFailure(register: () => void): DomainError | undefined {
	try {
		register();
	} catch (error) {
		return error instanceof DomainError ? error : undefined;
	}

	return undefined;
}

afterEach(() => {
	pluginAuthProviderBus.offPlugin(PLUGIN_A);
	pluginAuthProviderBus.offPlugin(PLUGIN_B);
});

describe("plugin auth provider registration", () => {
	test("refuses malformed providers and duplicate ids", () => {
		expect(failureCode(() => pluginAuthProviderBus.register(PLUGIN_A, passwordProvider("bad id", accept)))).toBe(
			"plugin.auth_provider_id_invalid",
		);
		expect(failureCode(() => pluginAuthProviderBus.register(PLUGIN_A, passwordProvider("ldap", accept, "")))).toBe(
			"plugin.auth_provider_name_invalid",
		);
		const noAuthenticate = passwordProvider("ldap", accept);
		Reflect.deleteProperty(noAuthenticate, "authenticate");
		expect(failureCode(() => pluginAuthProviderBus.register(PLUGIN_A, noAuthenticate))).toBe("plugin.auth_provider_authenticate_invalid");

		const unregister = pluginAuthProviderBus.register(PLUGIN_A, passwordProvider("ldap", accept));
		expect(failureCode(() => pluginAuthProviderBus.register(PLUGIN_B, passwordProvider("ldap", accept)))).toBe(
			"plugin.auth_provider_duplicate",
		);
		unregister();
		expect(pluginAuthProviderBus.list()).toEqual([]);
	});

	test("requires a complete flow pair and methods backed by an implemented flow", () => {
		expect(failureCode(() => pluginAuthProviderBus.register(PLUGIN_A, { id: "half", displayName: "Half", begin: deviceChallenge }))).toBe(
			"plugin.auth_provider_flow_invalid",
		);
		expect(failureCode(() => pluginAuthProviderBus.register(PLUGIN_A, { id: "none", displayName: "None" }))).toBe(
			"plugin.auth_provider_authenticate_invalid",
		);
		expect(
			failureCode(() =>
				pluginAuthProviderBus.register(PLUGIN_A, {
					id: "mismatch",
					displayName: "Mismatch",
					authenticate: accept,
					getMethods: () => DEVICES,
				}),
			),
		).toBe("plugin.auth_provider_methods_invalid");
		expect(
			failureCode(() => {
				const badMethod = { id: "bad", displayName: "Bad", type: "magic" } as unknown as PluginAuthMethod;

				return pluginAuthProviderBus.register(PLUGIN_A, {
					id: "bad-method",
					displayName: "Bad",
					authenticate: accept,
					getMethods: () => [badMethod],
				});
			}),
		).toBe("plugin.auth_provider_methods_invalid");
		expect(
			failureCode(() =>
				pluginAuthProviderBus.register(PLUGIN_A, {
					id: "bad-claims",
					displayName: "Bad",
					authenticate: accept,
					mapClaims: "nope" as unknown as NonNullable<PluginAuthProvider["mapClaims"]>,
				}),
			),
		).toBe("plugin.auth_provider_claims_invalid");
	});

	test("freezes the registered methods and isolates the provider from later mutation", () => {
		const provider = interactiveProvider("oidc", deviceChallenge, prove);
		pluginAuthProviderBus.register(PLUGIN_A, provider);

		const methods = pluginAuthProviderBus.get("oidc")?.methods;
		expect(Boolean(methods && Object.isFrozen(methods))).toBe(true);
		expect(methods).toEqual(DEVICES);
		Reflect.set(provider, "displayName", "Tampered");
		expect(pluginAuthProviderBus.get("oidc")?.displayName).toBe("Interactive");
	});

	test("lists only public fields, including methods, and drops a plugin's providers on unload", () => {
		pluginAuthProviderBus.register(PLUGIN_A, passwordProvider("ldap", accept, "Company LDAP"));
		pluginAuthProviderBus.register(PLUGIN_A, passwordProvider("oidc", accept));
		pluginAuthProviderBus.register(PLUGIN_B, interactiveProvider("saml", deviceChallenge, prove));

		expect(pluginAuthProviderBus.list()).toEqual([
			{ pluginId: PLUGIN_A, id: "ldap", displayName: "Company LDAP", methods: [PASSWORD_METHOD] },
			{ pluginId: PLUGIN_A, id: "oidc", displayName: "Identity", methods: [PASSWORD_METHOD] },
			{ pluginId: PLUGIN_B, id: "saml", displayName: "Interactive", methods: DEVICES },
		]);

		pluginAuthProviderBus.offPlugin(PLUGIN_A);
		expect(pluginAuthProviderBus.list()).toEqual([{ pluginId: PLUGIN_B, id: "saml", displayName: "Interactive", methods: DEVICES }]);
	});
});

describe("plugin auth provider shared bounds", () => {
	test("accepts ids, names and methods at the shared bounds and refuses one past them with the refusal message", () => {
		const eightMethods: PluginAuthMethod[] = Array.from({ length: 8 }, (_, index) => ({
			id: index === 0 ? "m".repeat(64) : `m${index}`,
			displayName: index === 0 ? "x".repeat(200) : `Method ${index}`,
			type: "password",
		}));
		pluginAuthProviderBus.register(PLUGIN_A, {
			id: "a".repeat(128),
			displayName: "x".repeat(200),
			authenticate: accept,
			getMethods: () => eightMethods,
		});
		expect(pluginAuthProviderBus.get("a".repeat(128))?.methods).toHaveLength(8);

		expect(registrationFailure(() => pluginAuthProviderBus.register(PLUGIN_A, passwordProvider("a".repeat(129), accept)))).toMatchObject({
			category: "validation",
			code: "plugin.auth_provider_id_invalid",
			message: "Plugin auth provider id is invalid",
		});
		expect(
			registrationFailure(() => pluginAuthProviderBus.register(PLUGIN_A, passwordProvider("long-name", accept, "x".repeat(201)))),
		).toMatchObject({
			category: "validation",
			code: "plugin.auth_provider_name_invalid",
			message: "Plugin auth provider display name is invalid",
		});
		expect(
			registrationFailure(() =>
				pluginAuthProviderBus.register(PLUGIN_A, {
					id: "nine-methods",
					displayName: "Nine",
					authenticate: accept,
					getMethods: () => [...eightMethods, { id: "m9", displayName: "Method 9", type: "password" }],
				}),
			),
		).toMatchObject({
			category: "validation",
			code: "plugin.auth_provider_methods_invalid",
			message: "Plugin auth provider methods are invalid",
		});
		expect(
			registrationFailure(() =>
				pluginAuthProviderBus.register(PLUGIN_A, {
					id: "long-method-id",
					displayName: "Long",
					authenticate: accept,
					getMethods: () => [{ id: "m".repeat(65), displayName: "Long", type: "password" }],
				}),
			),
		).toMatchObject({
			category: "validation",
			code: "plugin.auth_provider_methods_invalid",
			message: "Plugin auth provider method is invalid",
		});
		expect(
			registrationFailure(() =>
				pluginAuthProviderBus.register(PLUGIN_A, {
					id: "long-method-name",
					displayName: "Long",
					authenticate: accept,
					getMethods: () => [{ id: "ok", displayName: "x".repeat(513), type: "password" }],
				}),
			),
		).toMatchObject({
			category: "validation",
			code: "plugin.auth_provider_methods_invalid",
			message: "Plugin auth provider method is invalid",
		});
	});

	test("accepts a 512-character external id and treats a 513-character one as a non-match", async () => {
		pluginAuthProviderBus.register(
			PLUGIN_A,
			passwordProvider("bounded-id", async () => ({ externalId: "e".repeat(512) })),
		);
		pluginAuthProviderBus.register(
			PLUGIN_B,
			passwordProvider("overlong-id", async () => ({ externalId: "e".repeat(513) })),
		);

		await expect(pluginAuthProviderBus.authenticate("bounded-id", { username: "alice", password: "pw" }, 1000)).resolves.toEqual({
			externalId: "e".repeat(512),
		});
		await expect(pluginAuthProviderBus.authenticate("overlong-id", { username: "alice", password: "pw" }, 1000)).resolves.toBeNull();
	});
});

describe("plugin auth provider calls", () => {
	test("returns a validated result and rejects a malformed one", async () => {
		pluginAuthProviderBus.register(
			PLUGIN_A,
			passwordProvider("ldap", async () => ({ externalId: "  ext-1  ", email: " user@example.com ", username: "alice", displayName: "A" })),
		);
		pluginAuthProviderBus.register(
			PLUGIN_B,
			passwordProvider("saml", async () => ({ externalId: "" })),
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
				passwordProvider(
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
			passwordProvider("broken", () => {
				throw new Error("TOP-SECRET");
			}),
		);

		await expect(pluginAuthProviderBus.authenticate("broken", { username: "alice", password: "pw" }, 1000)).resolves.toBeNull();
	});

	test("does not expose the calling route's plugin request context to a provider", async () => {
		const routeContext: PluginRequestContext = {
			pluginId: PLUGIN_A,
			user: { id: "user-1", role: "user" },
			profileId: "profile-1",
			isPublic: false,
		};
		const seen: Array<string | undefined> = [];
		pluginAuthProviderBus.register(
			PLUGIN_A,
			passwordProvider("ldap", async () => {
				seen.push(currentPluginRequestContext()?.pluginId);
				await Promise.resolve();
				seen.push(currentPluginRequestContext()?.pluginId);

				return { externalId: "ext-1", email: "user@example.com" };
			}),
		);

		const result = await runWithPluginRequestContext(
			routeContext,
			async () => await pluginAuthProviderBus.authenticate("ldap", { username: "alice", password: "pw" }, 1000),
		);

		expect(result).toEqual({ externalId: "ext-1", email: "user@example.com" });
		expect(seen).toEqual([undefined, undefined]);
	});

	test("stops waiting when the caller aborts", async () => {
		pluginAuthProviderBus.register(
			PLUGIN_A,
			passwordProvider(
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

describe("interactive plugin auth calls", () => {
	const input = { methodId: "device", state: "host-state", redirectUri: "https://rv.example.com/v1/auth/plugin/oidc/callback" };

	test("validates a device challenge and clamps its expiry", async () => {
		pluginAuthProviderBus.register(
			PLUGIN_A,
			interactiveProvider(
				"oidc",
				async () => ({ type: "device", deviceCode: "code", verificationUrl: "https://idp.example.com/verify", expiresIn: 99999 }),
				prove,
			),
		);

		await expect(pluginAuthProviderBus.begin("oidc", input, 1000)).resolves.toEqual({
			type: "device",
			deviceCode: "code",
			verificationUrl: "https://idp.example.com/verify",
			expiresIn: 300,
		});
	});

	test("requires a redirect challenge to echo the host state and use https", async () => {
		pluginAuthProviderBus.register(
			PLUGIN_A,
			interactiveProvider("oidc", async ({ state }) => ({ type: "redirect", url: "https://idp.example.com/authorize", state }), prove, {
				getMethods: () => [{ id: "login", displayName: "Login", type: "redirect" }],
			}),
		);

		await expect(pluginAuthProviderBus.begin("oidc", input, 1000)).resolves.toEqual({
			type: "redirect",
			url: "https://idp.example.com/authorize",
			state: "host-state",
		});

		pluginAuthProviderBus.unregister(PLUGIN_A, "oidc");
		pluginAuthProviderBus.register(
			PLUGIN_A,
			interactiveProvider(
				"oidc",
				async () => ({ type: "redirect", url: "https://idp.example.com/authorize", state: "attacker-state" }),
				prove,
			),
		);
		await expect(pluginAuthProviderBus.begin("oidc", input, 1000)).resolves.toBeNull();

		pluginAuthProviderBus.unregister(PLUGIN_A, "oidc");
		pluginAuthProviderBus.register(
			PLUGIN_A,
			interactiveProvider("oidc", async ({ state }) => ({ type: "redirect", url: UNSAFE_URL, state }), prove),
		);
		await expect(pluginAuthProviderBus.begin("oidc", input, 1000)).resolves.toBeNull();
	});

	test("discards token-shaped fields in a completed identity", async () => {
		pluginAuthProviderBus.register(
			PLUGIN_A,
			interactiveProvider("oidc", deviceChallenge, async () => ({
				externalId: "ext-1",
				email: "user@example.com",
				token: "plugin-minted",
				session: "plugin-minted",
			})),
		);

		expect(await pluginAuthProviderBus.complete("oidc", { methodId: "device", deviceCode: "code" }, 1000)).toEqual({
			externalId: "ext-1",
			email: "user@example.com",
		});
	});

	test("maps and validates claims, dropping malformed groups as a whole", async () => {
		const mapClaims: NonNullable<PluginAuthProvider["mapClaims"]> = () => ({
			role: "admin",
			displayName: "Mapped User",
			email: "mapped@example.com",
			groups: ["team-a", "team-a", "team-b", "x".repeat(200)],
		});
		pluginAuthProviderBus.register(PLUGIN_A, interactiveProvider("oidc", deviceChallenge, prove, { mapClaims }));

		const identity = await pluginAuthProviderBus.complete("oidc", { methodId: "device", deviceCode: "code" }, 1000);
		expect(identity).not.toBeNull();
		const claims: PluginAuthClaims | undefined = identity ? await pluginAuthProviderBus.mapClaims("oidc", identity, 1000) : undefined;

		expect(claims).toEqual({ role: "admin", displayName: "Mapped User", email: "mapped@example.com" });
		expect(Boolean(claims && Object.isFrozen(claims))).toBe(true);
	});

	test("drops invalid claim shapes instead of trusting them", async () => {
		pluginAuthProviderBus.register(
			PLUGIN_A,
			interactiveProvider("oidc", deviceChallenge, prove, {
				mapClaims: () => ({ role: "root", groups: "team-a" }) as unknown as PluginAuthClaims,
			}),
		);

		await expect(pluginAuthProviderBus.mapClaims("oidc", { externalId: "ext-1" }, 1000)).resolves.toEqual({});
	});

	test("fails closed when begin or complete hangs", async () => {
		pluginAuthProviderBus.register(
			PLUGIN_A,
			interactiveProvider(
				"oidc",
				() =>
					new Promise<never>(() => {
						// Never settles: the host must impose its own deadline.
					}),
				() =>
					new Promise<never>(() => {
						// Never settles: the host must impose its own deadline.
					}),
			),
		);

		await expect(pluginAuthProviderBus.begin("oidc", input, 5)).resolves.toBeNull();
		await expect(pluginAuthProviderBus.complete("oidc", { methodId: "device" }, 5)).resolves.toBeNull();
	});
});
