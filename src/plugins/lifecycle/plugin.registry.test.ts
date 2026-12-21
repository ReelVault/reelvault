import { afterEach, describe, expect, it } from "bun:test";

import type {
	ConfigDefinition,
	MetadataProvider,
	PluginManifest,
	PluginRuntime,
	PluginUiManifest,
	ReelVaultPlugin,
	SubtitleProvider,
} from "@reelvault/sdk/plugin";

import { createProvider, createSubtitleProvider } from "../../../tests/helpers/plugin-entities.fixture";
import { PluginRegistry } from "./plugin.registry";

const plugin: ReelVaultPlugin = { setup: async () => undefined };

function createRuntime(id: string, providers: MetadataProvider[] = [], subtitleProviders: SubtitleProvider[] = []): PluginRuntime {
	const manifest: PluginManifest = {
		id,
		name: id,
		version: "1.0.0",
		entry: "./dist/index.js",
		capabilities: [],
	};

	return {
		manifest,
		plugin,
		state: "discovered",
		providerIds: providers.map((provider) => provider.id),
		subtitleProviderIds: subtitleProviders.map((provider) => provider.id),
		analyzerIds: [],
		jobNames: [],
	};
}

describe("plugin registry", () => {
	const registry = new PluginRegistry();

	afterEach(() => registry.clear());

	it("registers declarative runtime providers", () => {
		const provider = createProvider("tmdb");
		registry.register(createRuntime("metadata-tmdb", [provider]), [provider]);

		expect(registry.get("metadata-tmdb")?.manifest.id).toBe("metadata-tmdb");
		expect(registry.getProvider("tmdb")).toBe(provider);
		expect(registry.getProviderStatus()).toEqual([{ id: "tmdb", name: "TMDB", version: "1.0.0", pluginId: "metadata-tmdb" }]);
		expect(registry.get("metadata-tmdb")?.state).toBe("initialized");
		registry.enable("metadata-tmdb");
		expect(registry.get("metadata-tmdb")?.state).toBe("enabled");
	});

	it("records the runtime mode per plugin and drops it with the record", () => {
		registry.register(createRuntime("worker-hosted"), []);
		registry.setRuntimeMode("worker-hosted", "worker");

		expect(registry.getRuntimeMode("worker-hosted")).toBe("worker");
		registry.unregister("worker-hosted");
		expect(registry.getRuntimeMode("worker-hosted")).toBeUndefined();
	});

	it("counts live plugins per hosting mode and the terminated Workers", () => {
		registry.register(createRuntime("worker-hosted"), []);
		registry.register(createRuntime("process-hosted"), []);
		registry.setRuntimeMode("worker-hosted", "worker");
		registry.setRuntimeMode("process-hosted", "in-process");
		registry.recordWorkerTermination();
		registry.recordWorkerTermination();

		expect(registry.getRuntimeModeCounts()).toEqual({ "in-process": 1, worker: 1 });
		expect(registry.getWorkerTerminations()).toBe(2);

		// A failed record is kept for the admin, but it is not hosted anymore.
		registry.fail("worker-hosted", new Error("Worker crashed"));
		expect(registry.getRuntimeModeCounts()).toEqual({ "in-process": 1, worker: 0 });
	});

	it("registers and removes subtitle providers independently from metadata providers", () => {
		const provider = createSubtitleProvider("opensubtitles");
		registry.register(createRuntime("subtitles", [], [provider]), [], [], [provider]);

		expect(registry.getSubtitleProvider("opensubtitles")).toBe(provider);
		expect(registry.getSubtitleProviderStatus()).toEqual([
			{ id: "opensubtitles", name: "OPENSUBTITLES", version: "1.0.0", pluginId: "subtitles" },
		]);
		expect(registry.unregister("subtitles")).toBeTrue();
		expect(registry.getSubtitleProvider("opensubtitles")).toBeUndefined();
	});

	it("rejects duplicate plugin and provider identifiers", () => {
		const provider = createProvider("tmdb");
		registry.register(createRuntime("first", [provider]), [provider]);

		expect(() => registry.register(createRuntime("first"), [])).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.already_registered" }),
		);
		expect(() => registry.register(createRuntime("second", [createProvider("tmdb")]), [createProvider("tmdb")])).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.entity_conflict" }),
		);
	});

	it("does not partially register providers when validation fails", () => {
		const provider = createProvider("tmdb");
		registry.register(createRuntime("first", [provider]), [provider]);
		const duplicate = createProvider("tmdb");

		expect(() => registry.register(createRuntime("second", [duplicate]), [duplicate])).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.entity_conflict" }),
		);
		expect(registry.get("second")).toBeUndefined();
		expect(registry.getProviders()).toHaveLength(1);
	});

	it("keeps a failed declarative runtime status on its own record until unregistered", () => {
		registry.register(createRuntime("broken"), []);
		registry.fail("broken", new Error("Initialization failed"));

		// The failed record is status-only: no live runtime, but the admin status survives.
		expect(registry.get("broken")).toBeUndefined();
		expect(registry.getFailedStatuses()).toEqual([
			{
				id: "broken",
				name: "broken",
				version: "1.0.0",
				state: "failed",
				providers: 0,
				subtitleProviders: 0,
				jobs: 0,
				errorCode: "plugin.load_failed",
				failurePhase: "activation",
			},
		]);

		expect(registry.unregister("broken")).toBe(true);
		expect(registry.getFailedStatuses()).toEqual([]);
	});

	it("keeps the config definition of a failed plugin so it stays configurable", () => {
		const configDefinition: ConfigDefinition = {
			fields: {},
			descriptors: [{ name: "accessToken", type: "secret", label: "Access token", required: true }],
			parse: () => ({}),
		};
		registry.register(createRuntime("broken-config"), []);
		registry.fail("broken-config", new Error("Initialization failed"), configDefinition);

		expect(registry.get("broken-config")).toBeUndefined();
		expect(registry.getFailedStatuses()).toHaveLength(1);
		expect(registry.getConfigDefinition("broken-config")?.descriptors).toEqual(configDefinition.descriptors);
	});
});

describe("plugin registry: registered plugin state", () => {
	const registry = new PluginRegistry();

	afterEach(() => registry.clear());

	it("tracks a failed load by its lifecycle state and failing phase", () => {
		const runtime = createRuntime("broken-import");
		registry.begin(runtime.manifest);
		registry.advance(runtime.manifest.id, "validated", "config");
		registry.advance(runtime.manifest.id, "resolved", "entry");
		registry.markPhase(runtime.manifest.id, "import");

		registry.fail(runtime.manifest.id, new Error("Module could not be imported"));

		expect(registry.getFailedStatuses()).toEqual([
			{
				id: "broken-import",
				name: "broken-import",
				version: "1.0.0",
				state: "failed",
				providers: 0,
				subtitleProviders: 0,
				jobs: 0,
				errorCode: "plugin.load_failed",
				failurePhase: "import",
			},
		]);
	});

	it("rejects duplicate lifecycle transitions", () => {
		registry.begin(createRuntime("lifecycle").manifest);
		registry.advance("lifecycle", "validated", "config");
		registry.advance("lifecycle", "resolved", "entry");

		expect(() => registry.advance("lifecycle", "resolved", "entry")).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.state_invalid" }),
		);
	});

	it("removes all resources when a plugin is unregistered", () => {
		const provider = createProvider("tmdb");
		registry.register(createRuntime("metadata-tmdb", [provider]), [provider]);

		expect(registry.unregister("metadata-tmdb")).toBe(true);
		expect(registry.get("metadata-tmdb")).toBeUndefined();
		expect(registry.getProvider("tmdb")).toBeUndefined();
	});

	it("advances the generation by one on register and one on unregister so provider caches epoch", () => {
		const fresh = new PluginRegistry();
		const provider = createProvider("gen");
		fresh.register(createRuntime("gen-plugin", [provider]), [provider]);
		expect(fresh.getGeneration()).toBe(1);

		fresh.unregister("gen-plugin");
		expect(fresh.getGeneration()).toBe(2);
	});

	it("does not register a plugin whose batch names one provider twice, and leaves no state behind", () => {
		const first = createProvider("tmdb");
		const second = createProvider("tmdb");

		const fresh = new PluginRegistry();

		expect(() => fresh.register(createRuntime("batch", [first, second]), [first, second])).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.entity_duplicate", params: { id: "tmdb" } }),
		);
		expect(fresh.get("batch")).toBeUndefined();
		expect(fresh.getProvider("tmdb")).toBeUndefined();
		expect(fresh.getGeneration()).toBe(0);
	});

	it("merges csp sources from loaded plugins and drops them on unregister", () => {
		const first = createRuntime("org.example.first");
		first.manifest.csp = { "img-src": ["https://b.example.com"], "frame-src": ["https://player.example.com"] };
		const second = createRuntime("org.example.second");
		second.manifest.csp = { "img-src": ["https://a.example.com", "https://b.example.com"] };

		registry.register(first, []);
		registry.register(second, []);

		expect(registry.getCspDirectives()).toEqual({
			"img-src": ["https://a.example.com", "https://b.example.com"],
			"frame-src": ["https://player.example.com"],
		});

		registry.unregister("org.example.second");

		expect(registry.getCspDirectives()).toEqual({ "img-src": ["https://b.example.com"], "frame-src": ["https://player.example.com"] });
	});

	it("includes a discovered plugin's csp sources after the empty set was cached", () => {
		const cachedEmpty = registry.getCspDirectives();
		const discovered = createRuntime("org.example.discovered");
		registry.begin({ ...discovered.manifest, csp: { "img-src": ["https://images.example.com"] } });

		expect([cachedEmpty, registry.getCspDirectives()]).toEqual([{}, { "img-src": ["https://images.example.com"] }]);
	});

	it("leaves a plugin's csp sources out while the admin refuses them, and brings them back when allowed", () => {
		const plugin = createRuntime("org.example.refused");
		plugin.manifest.csp = { "frame-src": ["https://embed.example.com"] };
		registry.register(plugin, []);
		expect(registry.getCspDirectives()).toEqual({ "frame-src": ["https://embed.example.com"] });

		registry.setCspDisabled("org.example.refused", true);
		expect(registry.getCspDirectives()).toEqual({});

		registry.setCspDisabled("org.example.refused", false);
		expect(registry.getCspDirectives()).toEqual({ "frame-src": ["https://embed.example.com"] });
	});
});

describe("plugin registry: reload counter", () => {
	const registry = new PluginRegistry();

	afterEach(() => registry.clear());

	/** One successful load cycle: register, then unload as a reload does. */
	function load(id: string): void {
		registry.register(createRuntime(id), []);
		registry.unregister(id);
	}

	it("counts every successful load after the first as one reload, per plugin id", () => {
		load("org.example.a");
		load("org.example.a");
		load("org.example.a");
		load("org.example.b");

		expect([registry.getReloadCount("org.example.a"), registry.getReloadCount("org.example.b")]).toEqual([2, 0]);
		expect(registry.getReloadTotal()).toBe(2);
	});

	it("keeps a plugin's reloads across a failed reload, which adds none", () => {
		load("org.example.a");
		load("org.example.a");

		registry.begin(createRuntime("org.example.a").manifest);
		registry.fail("org.example.a", new Error("Module could not be imported"));

		expect(registry.getReloadCount("org.example.a")).toBe(1);

		load("org.example.a");
		expect(registry.getReloadCount("org.example.a")).toBe(2);
	});

	it("counts nothing for a first load that fails", () => {
		registry.begin(createRuntime("org.example.broken").manifest);
		registry.fail("org.example.broken", new Error("Module could not be imported"));

		expect([registry.getReloadCount("org.example.broken"), registry.getReloadTotal()]).toEqual([0, 0]);
	});

	it("resets the counts only on clear, not on unload", () => {
		load("org.example.a");
		load("org.example.a");

		registry.unregister("org.example.a");
		expect(registry.getReloadCount("org.example.a")).toBe(1);

		registry.clear();
		expect([registry.getReloadCount("org.example.a"), registry.getReloadTotal()]).toEqual([0, 0]);
	});
});

describe("plugin registry ui manifests", () => {
	const registry = new PluginRegistry();

	afterEach(() => registry.clear());

	const uiManifest: PluginUiManifest = {
		name: "Example UI",
		version: "1.0.0",
		entry: "./dist/ui/index.js",
		pages: [
			{ id: "public", path: "public", name: "Public", tag: "rv-example-public", nav: "user" },
			{ id: "admin", path: "admin", name: "Admin", tag: "rv-example-admin", nav: "admin", adminOnly: true },
		],
		dialogs: [
			{ id: "public-dialog", title: "Public", tag: "rv-example-public-dialog" },
			{ id: "admin-dialog", title: "Admin", tag: "rv-example-admin-dialog", adminOnly: true },
		],
		tabs: {
			details: [
				{ id: "public-tab", host: "details", label: "Public", page: "public" },
				{ id: "admin-tab", host: "details", label: "Admin", page: "admin", adminOnly: true },
			],
		},
		slots: {
			"player-footer": [
				{ label: "Public", action: { type: "page", page: "public" } },
				{ label: "Admin", action: { type: "page", page: "admin" } },
				{ label: "Admin dialog", action: { type: "dialog", dialog: "admin-dialog" } },
			],
		},
	};

	function registerEnabledUiPlugin(): void {
		registry.register(createRuntime("org.example.ui"), []);
		registry.enable("org.example.ui");
		registry.setUiManifest("org.example.ui", uiManifest);
	}

	it("omits disabled plugins entirely", () => {
		registry.register(createRuntime("org.example.ui"), []);
		registry.setUiManifest("org.example.ui", uiManifest);

		expect(registry.getUiManifestsForRole(true)).toEqual({});
	});

	it("returns the full manifest to admins", () => {
		registerEnabledUiPlugin();

		const manifest = registry.getUiManifestsForRole(true)["org.example.ui"];
		expect(manifest?.pages).toHaveLength(2);
		expect(manifest?.slots?.["player-footer"]).toHaveLength(3);
	});

	it("strips admin-only surfaces and their references for non-admins", () => {
		registerEnabledUiPlugin();

		const manifest = registry.getUiManifestsForRole(false)["org.example.ui"];
		expect(manifest?.pages?.map((page) => page.id)).toEqual(["public"]);
		expect(manifest?.dialogs?.map((dialog) => dialog.id)).toEqual(["public-dialog"]);
		expect(manifest?.tabs?.details?.map((tab) => tab.id)).toEqual(["public-tab"]);
		expect(manifest?.slots?.["player-footer"]).toHaveLength(1);
		expect(manifest?.slots?.["player-footer"]?.[0]?.label).toBe("Public");
	});

	it("applies administrator overrides before the role filter", () => {
		registerEnabledUiPlugin();

		const hidden = new Map([["org.example.ui", new Set(["page:public"])]]);
		const manifest = registry.getUiManifestsForRole(true, hidden)["org.example.ui"];

		expect(manifest?.pages?.map((page) => page.id)).toEqual(["admin"]);
		expect(manifest?.tabs?.details?.map((tab) => tab.id)).toEqual(["admin-tab"]);
		expect(registry.getUiManifestsForRole(false, hidden)["org.example.ui"]?.pages).toEqual([]);
	});

	it("omits a plugin whose master UI switch is off", () => {
		registerEnabledUiPlugin();

		expect(registry.getUiManifestsForRole(true, new Map([["org.example.ui", new Set(["*"])]]))).toEqual({});
	});

	it("drops the ui manifest when the plugin is unregistered", () => {
		registerEnabledUiPlugin();

		expect(registry.unregister("org.example.ui")).toBe(true);
		expect(registry.getUiManifest("org.example.ui")).toBeUndefined();
		expect(registry.getUiManifestsForRole(true)).toEqual({});
	});

	it("rejects two plugins that declare the same custom element tag", () => {
		registerEnabledUiPlugin();
		registry.register(createRuntime("org.example.other"), []);
		registry.enable("org.example.other");

		expect(() => registry.setUiManifest("org.example.other", { ...uiManifest, name: "Other" })).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.element_conflict" }),
		);
	});
});
