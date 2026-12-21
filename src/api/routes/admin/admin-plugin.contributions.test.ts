import { afterEach, beforeEach, expect, test } from "bun:test";

import type { PluginManifest } from "@reelvault/sdk/plugin";
import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { adminRoutes } from "@/api/routes/admin/admin.routes";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { pluginManager } from "@/plugins/lifecycle/plugin.manager";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { pluginHookBus } from "@/system/extensions/plugin.hooks";

import { stubSignedInSession } from "../../../../tests/helpers/better-auth-session.helper";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";

const db = useTestDatabase();
const app = new Elysia().use(domainErrorsMiddleware).use(adminRoutes);
const stubs: MethodStub[] = [];
const unsubscribers: Array<() => void> = [];
const PLUGIN_ID = "org.example.contributions-route";
const MISSING_PLUGIN_ID = "org.example.contributions-route-missing";

const manifest: PluginManifest = {
	id: PLUGIN_ID,
	name: "Contributions route fixture",
	version: "1.0.0",
	entry: "./index.mjs",
	capabilities: ["eventHandler"],
	apiVersion: 2,
	contributes: {
		routes: [{ method: "GET", path: "/status", access: "user" }],
	},
};

beforeEach(async () => {
	await db
		.client()
		.insert(schema.users)
		.values({ id: "admin-1", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" });
	// The fixture's manifest stands in for a package on disk; every other id keeps the real lookup.
	const installedManifest = pluginManager.getManifest.bind(pluginManager);
	stubs.push(
		stubSignedInSession("admin-1", "admin"),
		stubMethod(pluginManager, "getManifest", async (pluginId: string) =>
			pluginId === PLUGIN_ID ? manifest : await installedManifest(pluginId),
		),
	);
	unsubscribers.push(
		pluginHookBus.register(PLUGIN_ID, "beforeMetadataSave", () => undefined),
		pluginEventBus.on(PLUGIN_ID, "plugin.enabled", () => undefined),
	);
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	for (const unsubscribe of unsubscribers.splice(0).toReversed()) unsubscribe();
});

const headers = { authorization: "Bearer admin", "content-type": "application/json" };
const url = (pluginId: string) => `http://localhost/admin/plugins/${pluginId}/contributions`;

test("the contributions route rejects an unauthenticated request", async () => {
	const response = await app.handle(new Request(url(PLUGIN_ID)));

	expect(response.status).toBe(401);
});

test("the contributions route reports an unknown plugin as not found", async () => {
	const response = await app.handle(new Request(url(MISSING_PLUGIN_ID), { headers }));

	expect(response.status).toBe(404);
	expect(await response.json()).toMatchObject({ code: "plugin.not_found", params: { pluginId: MISSING_PLUGIN_ID } });
});

test("the contributions route serves the declared summary and the live registrations of an unloaded plugin", async () => {
	const response = await app.handle(new Request(url(PLUGIN_ID), { headers }));

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({
		declared: {
			routes: [{ method: "GET", path: "/status", access: "user" }],
			events: [],
			jobs: [],
			operations: [],
			providers: [],
			services: [],
			hooks: [],
			accessPolicies: [],
		},
		runtime: {
			routes: [],
			events: ["plugin.enabled"],
			jobs: [],
			operations: [],
			providers: [],
			services: [],
			hooks: ["beforeMetadataSave"],
			accessPolicies: [],
		},
		quotas: { usage: { storageBytes: 0, httpRequests: 0 } },
	});
});
