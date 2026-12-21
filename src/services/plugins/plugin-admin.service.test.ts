import { afterEach, expect, test } from "bun:test";

import type { PluginRuntime } from "@reelvault/sdk/plugin";

import { pluginCatalogService } from "@/plugins/catalog/plugin-catalog.service";
import { pluginManager } from "@/plugins/lifecycle/plugin.manager";
import { pluginRegistry } from "@/plugins/lifecycle/plugin.registry";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { pluginAdminService } from "./plugin-admin.service";

const stubs: Array<{ restore(): void }> = [];
afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	pluginRegistry.clear();
});

function runtime(id: string): PluginRuntime {
	return {
		manifest: { id, name: id, version: "1.0.0", entry: "./dist/index.js", capabilities: [] },
		plugin: { setup: async () => undefined },
		state: "discovered",
		providerIds: [],
		subtitleProviderIds: [],
		analyzerIds: [],
		jobNames: [],
	};
}

const STATUS_A = {
	id: "org.example.a",
	name: "Plugin A",
	version: "1.0.0",
	state: "enabled",
	providers: 1,
	subtitleProviders: 2,
	jobs: 3,
} as const;

const STATUS_B = {
	id: "org.example.b",
	name: "Plugin B",
	version: "2.0.0",
	state: "disabled",
	providers: 0,
	subtitleProviders: 0,
	jobs: 0,
} as const;

const DETAILS_A = {
	capabilities: ["http"],
	installedAt: "2026-01-02T00:00:00.000Z",
	source: "upload",
	integrityOk: true,
	cspDisabled: false,
	pinned: false,
};
const DETAILS_B = { capabilities: ["storage"] };

function stubReads(updatable: ReadonlySet<string>): void {
	stubs.push(
		stubMethod(pluginManager, "getStatus", () => [STATUS_A, STATUS_B]),
		stubMethod(pluginManager, "getPackageDetails", (pluginId: string) => Promise.resolve(pluginId === STATUS_A.id ? DETAILS_A : DETAILS_B)),
		stubMethod(pluginCatalogService, "updatablePluginIds", () => Promise.resolve(updatable)),
	);
}

function stubLifecycle(initialState: "enabled" | "disabled"): void {
	let state = initialState;
	stubs.push(
		stubMethod(pluginManager, "getStatus", () => [{ ...STATUS_A, state }]),
		stubMethod(pluginManager, "getPackageDetails", () => Promise.resolve(DETAILS_A)),
		stubMethod(pluginManager, "setEnabled", (_pluginId: string, enabled: boolean) => {
			state = enabled ? "enabled" : "disabled";
		}),
		stubMethod(pluginManager, "reload", () => {
			state = "disabled";
		}),
		stubMethod(pluginCatalogService, "updatablePluginIds", () => Promise.resolve(new Set<string>())),
	);
}

test("list attaches package details and update flags to every status", async () => {
	stubReads(new Set([STATUS_A.id]));

	expect(await pluginAdminService.list()).toEqual([
		{
			id: "org.example.a",
			name: "Plugin A",
			version: "1.0.0",
			state: "enabled",
			providers: 1,
			subtitleProviders: 2,
			jobs: 3,
			capabilities: ["http"],
			installedAt: "2026-01-02T00:00:00.000Z",
			source: "upload",
			integrityOk: true,
			cspDisabled: false,
			pinned: false,
			updateAvailable: true,
			reloadCount: 0,
			restartRecommended: false,
		},
		{
			id: "org.example.b",
			name: "Plugin B",
			version: "2.0.0",
			state: "disabled",
			providers: 0,
			subtitleProviders: 0,
			jobs: 0,
			capabilities: ["storage"],
			updateAvailable: false,
			reloadCount: 0,
			restartRecommended: false,
		},
	]);
});

test("list attaches server-owned plugin actions when the caller may manage plugins", async () => {
	stubReads(new Set([STATUS_A.id]));

	const list = await pluginAdminService.list(["plugin.manage"]);

	expect(list[0]?.actions).toEqual({
		install: { allowed: true },
		edit: { allowed: true },
		manage: { allowed: true },
		delete: { allowed: true },
	});
	expect(list[1]?.actions?.edit).toEqual({ allowed: false, code: "plugin.disabled" });
});

test("get returns the matching plugin with its details and update flag", async () => {
	stubReads(new Set([STATUS_B.id]));

	expect(await pluginAdminService.get(STATUS_B.id)).toEqual({
		id: "org.example.b",
		name: "Plugin B",
		version: "2.0.0",
		state: "disabled",
		providers: 0,
		subtitleProviders: 0,
		jobs: 0,
		capabilities: ["storage"],
		updateAvailable: true,
		reloadCount: 0,
		restartRecommended: false,
	});
});

test("list reports a plugin's reloads and the server-owned restart hint at the threshold", async () => {
	stubReads(new Set());
	for (let cycle = 0; cycle < 11; cycle += 1) {
		pluginRegistry.register(runtime(STATUS_A.id), []);
		pluginRegistry.unregister(STATUS_A.id);
	}

	const list = await pluginAdminService.list();

	expect(list.find((plugin) => plugin.id === STATUS_A.id)).toMatchObject({ reloadCount: 10, restartRecommended: true });
	expect(list.find((plugin) => plugin.id === STATUS_B.id)).toMatchObject({ reloadCount: 0, restartRecommended: false });
});

test("get returns undefined for an unknown plugin id", async () => {
	stubReads(new Set([STATUS_A.id]));

	expect(await pluginAdminService.get("org.example.unknown")).toBeUndefined();
});

test("enable applies the change and returns the recorded enabled status", async () => {
	stubLifecycle("disabled");

	expect(await pluginAdminService.enable(STATUS_A.id)).toMatchObject({
		id: "org.example.a",
		state: "enabled",
		capabilities: ["http"],
		updateAvailable: false,
	});
});

test("disable applies the change and returns the recorded disabled status", async () => {
	stubLifecycle("enabled");

	expect(await pluginAdminService.disable(STATUS_A.id)).toMatchObject({
		id: "org.example.a",
		state: "disabled",
		capabilities: ["http"],
		updateAvailable: false,
	});
});

test("reload applies the change and returns the refreshed status", async () => {
	stubLifecycle("enabled");

	expect(await pluginAdminService.reload(STATUS_A.id)).toMatchObject({
		id: "org.example.a",
		state: "disabled",
		capabilities: ["http"],
		updateAvailable: false,
	});
});
