import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { PluginHttpRequest, PluginHttpRoute, PluginManifest, PluginRuntime, ReelVaultPlugin } from "@reelvault/sdk/plugin";
import { Type } from "@sinclair/typebox";

import { currentPluginRequestContext, type PluginRequestContext } from "@/plugins/lifecycle/host/plugin-request-context.store";
import { pluginRegistry } from "@/plugins/lifecycle/plugin.registry";
import { pluginRoutesRegistry } from "@/plugins/runtime/plugin.routes";

import { insertProfilePolicies, insertProfiles, insertUsers } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { type PluginRouteDispatchInput, pluginRouteDispatchService } from "./plugin-route-dispatch.service";

// Routes, plugin state and users run against the real registries and the migrated test database.
// The plugin's own route handler is the only fake: it stands in for code a plugin directory would load.
const db = useTestDatabase();
const PLUGIN_ID = "org.reelvault.routed";
const manifest: PluginManifest = { id: PLUGIN_ID, name: "Routed plugin", version: "1.0.0", entry: "./dist/index.js", capabilities: [] };
const plugin: ReelVaultPlugin = { setup: async () => undefined };

/** Requests the route handler received, in order. */
const handled: PluginHttpRequest[] = [];

function echoRoute(overrides: Partial<PluginHttpRoute> = {}): PluginHttpRoute {
	return {
		method: "GET",
		path: "/items/:id",
		access: "admin",
		handler: (request) => {
			handled.push(request);

			return Promise.resolve({ body: { ok: true } });
		},
		...overrides,
	};
}

/** Registers the plugin with its routes, then enables or disables it. */
function registerPlugin(routes: PluginHttpRoute[], state: "enabled" | "disabled" = "enabled"): void {
	const runtime: PluginRuntime = {
		manifest,
		plugin,
		state: "discovered",
		providerIds: [],
		subtitleProviderIds: [],
		analyzerIds: [],
		jobNames: [],
	};
	pluginRegistry.register(runtime, []);
	if (state === "enabled") pluginRegistry.enable(PLUGIN_ID);
	else pluginRegistry.disable(PLUGIN_ID);
	pluginRoutesRegistry.register(PLUGIN_ID, routes);
}

function createInput(overrides: Partial<PluginRouteDispatchInput> = {}): PluginRouteDispatchInput {
	return {
		pluginId: PLUGIN_ID,
		method: "GET",
		path: "/items/42",
		query: { page: "2" },
		body: undefined,
		user: { id: "user-1", role: "user" },
		...overrides,
	};
}

beforeEach(async () => {
	await insertUsers(db.client(), [
		{ id: "user-1", name: "Admin", email: "admin@example.test", emailVerified: true, role: "admin" },
		{ id: "user-2", name: "Member", email: "member@example.test", emailVerified: true, role: "user" },
	]);
});

afterEach(() => {
	pluginRegistry.clear();
	pluginRoutesRegistry.unregisterPlugin(PLUGIN_ID);
	handled.length = 0;
});

describe("pluginRouteDispatchService", () => {
	test("refuses a plugin id the root route's params schema would reject", async () => {
		registerPlugin([echoRoute()]);

		await expect(pluginRouteDispatchService.dispatch(createInput({ pluginId: "bad id" }))).resolves.toMatchObject({
			type: "invalid_request",
		});
		await expect(pluginRouteDispatchService.dispatch(createInput({ pluginId: "a".repeat(129) }))).resolves.toMatchObject({
			type: "invalid_request",
		});
		expect(handled).toEqual([]);
	});

	test("returns not_found when no route matches the path", async () => {
		registerPlugin([echoRoute()]);

		await expect(pluginRouteDispatchService.dispatch(createInput({ path: "/missing" }))).resolves.toEqual({ type: "not_found" });
	});

	test("returns not_found without running the handler when the plugin is disabled", async () => {
		registerPlugin([echoRoute()], "disabled");

		await expect(pluginRouteDispatchService.dispatch(createInput())).resolves.toEqual({ type: "not_found" });
		expect(handled).toEqual([]);
	});

	test("refuses an unauthorized caller without reading its body", async () => {
		registerPlugin([echoRoute()]);
		let bodyRead = false;

		const result = await pluginRouteDispatchService.dispatch(
			createInput({
				user: { id: "user-2", role: "user" },
				readBody: () => {
					bodyRead = true;

					return { body: { secret: true } };
				},
			}),
		);

		expect(result).toMatchObject({ type: "forbidden" });
		expect(bodyRead).toBe(false);
		expect(handled).toEqual([]);
	});

	test("reads the body for an authorized route after checking access", async () => {
		registerPlugin([echoRoute({ method: "POST", path: "/items" })]);
		let bodyRead = false;

		const result = await pluginRouteDispatchService.dispatch(
			createInput({
				method: "POST",
				path: "/items",
				user: { id: "user-1", role: "admin" },
				readBody: () => {
					bodyRead = true;

					return { body: { count: 3 } };
				},
			}),
		);

		expect(result).toMatchObject({ type: "success" });
		expect(bodyRead).toBe(true);
		expect(handled[0]?.body).toEqual({ count: 3 });
	});

	test("rejects unauthenticated callers before the route handler runs", async () => {
		registerPlugin([echoRoute()]);

		await expect(pluginRouteDispatchService.dispatch(createInput({ user: { id: "" } }))).resolves.toMatchObject({ type: "forbidden" });
		expect(handled).toEqual([]);
	});

	test("a route without an access rule refuses a signed-in non-admin caller and the handler never runs", async () => {
		registerPlugin([echoRoute()]);

		await expect(pluginRouteDispatchService.dispatch(createInput({ user: { id: "user-2", role: "user" } }))).resolves.toMatchObject({
			type: "forbidden",
		});
		expect(handled).toEqual([]);
	});

	test("a route without an access rule runs for an administrator", async () => {
		registerPlugin([echoRoute()]);

		await expect(pluginRouteDispatchService.dispatch(createInput({ user: { id: "user-1", role: "admin" } }))).resolves.toMatchObject({
			type: "success",
			status: 200,
			body: { ok: true },
		});
	});
});

describe("pluginRouteDispatchService access rules", () => {
	test("public routes run without a session and keep exact raw bytes anonymous", async () => {
		registerPlugin([echoRoute({ access: "public" })]);
		const rawBody = new TextEncoder().encode('{"event":"media.file.ready"}');

		await expect(
			pluginRouteDispatchService.dispatch(createInput({ user: { id: "" }, body: { event: "media.file.ready" }, rawBody })),
		).resolves.toMatchObject({ type: "success", status: 200 });

		expect(handled).toHaveLength(1);
		expect(handled[0]?.rawBody).toEqual(rawBody);
		expect(handled[0]?.isPublic).toBe(true);
		expect(handled[0]?.user).toStrictEqual({ id: "", role: "public" });
	});

	test("user routes run for a signed-in non-admin caller", async () => {
		registerPlugin([echoRoute({ access: "user" })]);

		await expect(pluginRouteDispatchService.dispatch(createInput({ user: { id: "user-2", role: "user" } }))).resolves.toMatchObject({
			type: "success",
			status: 200,
			body: { ok: true },
		});
	});

	test("user routes refuse a caller without a session", async () => {
		registerPlugin([echoRoute({ access: "user" })]);

		await expect(pluginRouteDispatchService.dispatch(createInput({ user: { id: "" } }))).resolves.toMatchObject({
			type: "forbidden",
		});
		expect(handled).toEqual([]);
	});

	test("admin routes accept the request's admin role even when the stored role is user", async () => {
		registerPlugin([echoRoute({ access: "admin" })]);

		// user-2 is stored as a plain user, so only the request's own role can make this pass.
		await expect(pluginRouteDispatchService.dispatch(createInput({ user: { id: "user-2", role: "admin" } }))).resolves.toMatchObject({
			type: "success",
			status: 200,
		});
	});

	test("admin routes check the stored role when the request role is not admin", async () => {
		registerPlugin([echoRoute({ access: "admin" })]);

		// user-1 is stored as an admin.
		await expect(pluginRouteDispatchService.dispatch(createInput({ user: { id: "user-1", role: "user" } }))).resolves.toMatchObject({
			type: "success",
		});
	});

	test("admin routes refuse an administrator on a profile whose policy locks switching, and the handler never runs", async () => {
		await insertProfilePolicies(db.client(), { id: "policy-locked", name: "Locked", rules: { "profiles.lockSwitching": true } });
		await insertProfiles(db.client(), [{ id: "profile-locked", userId: "user-1", name: "Locked", policyId: "policy-locked" }]);
		registerPlugin([echoRoute({ access: "admin" })]);

		await expect(
			pluginRouteDispatchService.dispatch(createInput({ user: { id: "user-1", role: "admin", profileId: "profile-locked" } })),
		).resolves.toMatchObject({ type: "forbidden", code: "auth.admin_profile_restricted" });
		expect(handled).toEqual([]);
	});

	test("admin routes refuse a read-only API key even when its creator is an administrator, and the handler never runs", async () => {
		registerPlugin([echoRoute({ access: "admin" })]);

		await expect(
			pluginRouteDispatchService.dispatch(createInput({ user: { id: "user-1", role: "admin", apiKeyScope: "read_only" } })),
		).resolves.toMatchObject({ type: "forbidden", code: "api_key.read_only" });
		expect(handled).toEqual([]);
	});

	test("admin routes refuse a caller whose stored role is not admin", async () => {
		registerPlugin([echoRoute({ access: "admin" })]);

		await expect(pluginRouteDispatchService.dispatch(createInput({ user: { id: "user-2", role: "user" } }))).resolves.toMatchObject({
			type: "forbidden",
		});
		expect(handled).toEqual([]);
	});
});

describe("pluginRouteDispatchService request handling", () => {
	test("reports a body that breaks the route's schema as invalid_request without running the handler", async () => {
		registerPlugin([echoRoute({ method: "POST", path: "/items", access: "user", body: Type.Object({ count: Type.Number() }) })]);

		await expect(
			pluginRouteDispatchService.dispatch(createInput({ method: "POST", path: "/items", body: { bad: true } })),
		).resolves.toMatchObject({ type: "invalid_request" });
		expect(handled).toEqual([]);
	});

	test("rethrows an error the route handler throws", async () => {
		const handlerFailure = new Error("handler exploded");
		registerPlugin([echoRoute({ access: "user", handler: () => Promise.reject(handlerFailure) })]);

		await expect(pluginRouteDispatchService.dispatch(createInput())).rejects.toBe(handlerFailure);
	});

	test("passes params, query, headers and the caller to the handler, defaulting the role to user", async () => {
		registerPlugin([echoRoute({ access: "user" })]);

		await pluginRouteDispatchService.dispatch(createInput({ headers: { "x-custom": "1" }, user: { id: "user-9" } }));

		expect(handled).toEqual([
			{
				params: { id: "42" },
				query: { page: "2" },
				headers: { "x-custom": "1" },
				body: undefined,
				rawBody: undefined,
				isPublic: false,
				user: { id: "user-9", role: "user", profileId: undefined },
			},
		]);
	});

	test("gives the handler the caller's display name and active profile on its user", async () => {
		registerPlugin([echoRoute({ access: "user" })]);

		await pluginRouteDispatchService.dispatch(
			createInput({ user: { id: "user-1", role: "user", name: "Admin", profileId: "profile-1", profileName: "Main" } }),
		);

		expect(handled[0]?.user).toStrictEqual({
			id: "user-1",
			role: "user",
			name: "Admin",
			profileId: "profile-1",
			profileName: "Main",
		});
	});

	test("withholds the caller's session and API key from the handler", async () => {
		registerPlugin([echoRoute({ access: "user" })]);

		await pluginRouteDispatchService.dispatch(
			createInput({
				headers: {
					cookie: "better-auth.session_token=session-value",
					authorization: "Bearer token",
					"x-api-key": "rv_key",
					"x-custom": "1",
				},
			}),
		);

		expect(handled.map((request) => request.headers)).toEqual([{ "x-custom": "1" }]);
	});
});

describe("pluginRouteDispatchService request context", () => {
	const observed: Array<PluginRequestContext | undefined> = [];

	function observeContext(overrides: Partial<PluginHttpRoute> = {}): PluginHttpRoute {
		return echoRoute({
			...overrides,
			handler: (request) => {
				handled.push(request);
				observed.push(currentPluginRequestContext());
				return Promise.resolve({ body: { ok: true } });
			},
		});
	}

	afterEach(() => {
		observed.length = 0;
	});

	test("gives the handler the caller's plugin, display name, user and profile", async () => {
		registerPlugin([observeContext({ access: "user" })]);

		await pluginRouteDispatchService.dispatch(
			createInput({ user: { id: "user-1", role: "admin", name: "Admin", profileId: "profile-1", profileName: "Main" } }),
		);

		expect(observed).toStrictEqual([
			{
				pluginId: PLUGIN_ID,
				user: { id: "user-1", role: "admin", name: "Admin", profileId: "profile-1", profileName: "Main" },
				profileId: "profile-1",
				isPublic: false,
			},
		]);
		expect(currentPluginRequestContext()).toBeUndefined();
	});

	test("public routes keep the handler's user anonymous without caller names or profile", async () => {
		registerPlugin([observeContext({ access: "public" })]);

		await pluginRouteDispatchService.dispatch(
			createInput({ user: { id: "user-1", role: "admin", name: "Admin", profileId: "profile-1", profileName: "Main" } }),
		);

		expect(observed).toStrictEqual([{ pluginId: PLUGIN_ID, user: { id: "", role: "public" }, isPublic: true }]);
		expect(handled[0]?.user).toStrictEqual({ id: "", role: "public" });
	});
});
