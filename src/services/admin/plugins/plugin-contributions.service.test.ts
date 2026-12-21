import { afterEach, expect, test } from "bun:test";

import type { PluginManifest } from "@reelvault/sdk/plugin";

import { assertPluginHttpQuota } from "@/plugins/capabilities/plugin.http";
import type { PluginScopeRuntimeContributions } from "@/plugins/lifecycle/host/plugin.scope";
import { pluginManager } from "@/plugins/lifecycle/plugin.manager";
import { pluginBlobData, pluginStorageData } from "@/services/plugins/plugin-data.service";
import { pluginAccessBus } from "@/system/extensions/plugin.access";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { pluginHookBus } from "@/system/extensions/plugin.hooks";
import { pluginServicesBus } from "@/system/extensions/plugin.services";

import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { getPluginContributions } from "./plugin-contributions.service";

useTestDatabase();

const DECLARED_PLUGIN_ID = "org.example.contributions.declared";
const LOADED_PLUGIN_ID = "org.example.contributions.loaded";
const OTHER_PLUGIN_ID = "org.example.contributions.other";
const MISSING_PLUGIN_ID = "org.example.contributions.missing";

const stubs: MethodStub[] = [];
const unsubscribers: Array<() => void> = [];

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	for (const unsubscribe of unsubscribers.splice(0).toReversed()) unsubscribe();
	pluginAccessBus.offPlugin(LOADED_PLUGIN_ID);
	pluginServicesBus.offPlugin(LOADED_PLUGIN_ID);
	pluginServicesBus.offPlugin(OTHER_PLUGIN_ID);
});

const declaredManifest: PluginManifest = {
	id: DECLARED_PLUGIN_ID,
	name: "Declared contributions fixture",
	version: "1.0.0",
	entry: "./index.mjs",
	capabilities: ["eventHandler", "storage", "httpFetch"],
	apiVersion: 2,
	contributes: {
		routes: [{ method: "GET", path: "/status", access: "public" }],
		events: ["media.file.discovered"],
		jobs: ["refresh"],
		operations: [{ id: "search.query", phase: "before" }],
		providers: [{ id: "catalog", kind: "metadata" }],
		services: [{ id: "org.example.contributions-store", version: "1.0.0" }],
	},
	quotas: { storageBytes: 4096, httpRequestsPerMinute: 30, cpuMsPerCall: 50, memoryBytes: 67_108_864 },
};

const loadedManifest: PluginManifest = {
	id: LOADED_PLUGIN_ID,
	name: "Loaded contributions fixture",
	version: "2.0.0",
	entry: "./index.mjs",
	capabilities: ["eventHandler", "storage"],
	apiVersion: 2,
	contributes: {
		routes: [{ method: "POST", path: "/sync", access: "admin" }],
		events: ["media.file.discovered"],
		jobs: ["refresh"],
		operations: [{ id: "search.query", phase: "after" }],
		providers: [{ id: "catalog", kind: "metadata" }],
		services: [{ id: "org.example.contributions-store", version: "1.0.0" }],
	},
	quotas: { storageBytes: 4096, httpRequestsPerMinute: 4 },
};

const scopeSnapshot: PluginScopeRuntimeContributions = {
	routes: [{ method: "POST", path: "/sync", access: "admin" }],
	events: [],
	jobs: ["refresh"],
	operations: [{ id: "search.query", phase: "after" }],
	providers: [{ id: "catalog", kind: "metadata" }],
};

test("reports the manifest's declared contributions with empty runtime lists while the plugin is not loaded", async () => {
	stubs.push(stubMethod(pluginManager, "getManifest", async () => declaredManifest));

	expect(await getPluginContributions(DECLARED_PLUGIN_ID)).toEqual({
		declared: {
			routes: [{ method: "GET", path: "/status", access: "public" }],
			events: ["media.file.discovered"],
			jobs: ["refresh"],
			operations: [{ id: "search.query", phase: "before" }],
			providers: [{ id: "catalog", kind: "metadata" }],
			services: [{ id: "org.example.contributions-store", version: "1.0.0" }],
			hooks: [],
			accessPolicies: [],
		},
		runtime: { routes: [], events: [], jobs: [], operations: [], providers: [], services: [], hooks: [], accessPolicies: [] },
		quotas: {
			declared: { storageBytes: 4096, httpRequestsPerMinute: 30, cpuMsPerCall: 50, memoryBytes: 67_108_864 },
			usage: { storageBytes: 0, httpRequests: 0 },
		},
	});
});

test("aggregates the live registrations and quota use of a loaded plugin", async () => {
	// The request window is measured against the clock; pin it so the reset is a fact, not a race.
	stubs.push(stubMethod(Date, "now", () => 1_000_000));
	stubs.push(stubMethod(pluginManager, "getManifest", async () => loadedManifest));
	stubs.push(stubMethod(pluginManager, "getRuntimeContributions", () => scopeSnapshot));

	unsubscribers.push(
		// Registration order differs from declaration order: the report follows the hook points' declaration order.
		pluginHookBus.register(LOADED_PLUGIN_ID, "beforeMetadataSave", () => undefined),
		pluginHookBus.register(LOADED_PLUGIN_ID, "beforeMediaRecognition", () => undefined),
		pluginEventBus.on(LOADED_PLUGIN_ID, "plugin.enabled", () => undefined),
		pluginEventBus.on(LOADED_PLUGIN_ID, "media.file.ready", () => undefined),
	);
	pluginAccessBus.register(LOADED_PLUGIN_ID, { id: "paywall", beforeAccess: () => undefined });
	pluginServicesBus.provide(LOADED_PLUGIN_ID, { id: "org.example.contributions-store", version: "1.0.0" }, { value: "mine" });
	pluginServicesBus.provide(OTHER_PLUGIN_ID, { id: "org.example.other-store", version: "2.0.0" }, { value: "theirs" });

	await Promise.all([
		pluginStorageData.set(LOADED_PLUGIN_ID, "settings", JSON.stringify({ theme: "dark" })),
		pluginBlobData.set({
			pluginId: LOADED_PLUGIN_ID,
			key: "poster",
			storageKey: "contributions-poster",
			contentType: "image/png",
			size: 512,
			expiresAt: new Date("2099-01-01T00:00:00.000Z"),
			createdAt: new Date(1_000_000),
			updatedAt: new Date(1_000_000),
		}),
	]);
	assertPluginHttpQuota(LOADED_PLUGIN_ID, 4);

	const view = await getPluginContributions(LOADED_PLUGIN_ID);

	expect(view.declared).toEqual({
		routes: [{ method: "POST", path: "/sync", access: "admin" }],
		events: ["media.file.discovered"],
		jobs: ["refresh"],
		operations: [{ id: "search.query", phase: "after" }],
		providers: [{ id: "catalog", kind: "metadata" }],
		services: [{ id: "org.example.contributions-store", version: "1.0.0" }],
		hooks: [],
		accessPolicies: [],
	});
	expect(view.runtime).toEqual({
		routes: [{ method: "POST", path: "/sync", access: "admin" }],
		events: ["media.file.ready", "plugin.enabled"],
		jobs: ["refresh"],
		operations: [{ id: "search.query", phase: "after" }],
		providers: [{ id: "catalog", kind: "metadata" }],
		services: [{ id: "org.example.contributions-store", version: "1.0.0" }],
		hooks: ["beforeMediaRecognition", "beforeMetadataSave"],
		accessPolicies: ["paywall"],
	});
	// 16 bytes of JSON text plus the 512-byte blob share one storage allowance.
	expect(view.quotas).toEqual({
		declared: { storageBytes: 4096, httpRequestsPerMinute: 4 },
		usage: { storageBytes: 528, httpRequests: 1, httpResetSeconds: 60 },
	});
});

test("refuses an unknown plugin id as not found", async () => {
	await expect(getPluginContributions(MISSING_PLUGIN_ID)).rejects.toMatchObject({
		category: "not_found",
		code: "plugin.not_found",
		params: { pluginId: MISSING_PLUGIN_ID },
	});
});
