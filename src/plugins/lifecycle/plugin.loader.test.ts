import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { PluginManifest } from "@reelvault/sdk/plugin";
import { write } from "bun";

import { consentFromManifest, consentFromManifestForPlugin, pluginGrantsService } from "@/services/plugins/plugin-grants.service";
import { pluginAuthProviderBus } from "@/system/extensions/plugin.auth-providers";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { workerService } from "@/workers/worker.service";

import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { calculateDirectoryIntegrityWithSymlinkCheck } from "./installer/directory-hash.utils";
import type { PluginConfig } from "./plugin.config";
import { PluginLoader } from "./plugin.loader";
import { PluginRegistry } from "./plugin.registry";

const DOMAIN_ERRORS_MODULE = join(import.meta.dir, "../../utils/errors/domain.errors.ts");
const SDK_CONFIG_MODULE = join(import.meta.dir, "../../../node_modules/@reelvault/sdk/dist/plugin/config.mjs");
const lenientConfigKey = "__reelvaultPluginLenientConfig";
const lifecycleKey = "__reelvaultPluginLifecycle";
const reloadKey = "__reelvaultPluginReload";
const failUnloadKey = "__reelvaultPluginFailUnload";
const analyzerDisposeKey = "__reelvaultPluginAnalyzerDispose";
const jobRegistrationKey = "__reelvaultPluginJobRegistration";
const manifestContractKey = "__reelvaultPluginManifestContract";
const temporaryDirectories: string[] = [];
// loadAll purges expired plugin blobs, so each test gets a migrated database.
useTestDatabase();

afterEach(async () => {
	Reflect.deleteProperty(globalThis, lifecycleKey);
	Reflect.deleteProperty(globalThis, reloadKey);
	Reflect.deleteProperty(globalThis, failUnloadKey);
	Reflect.deleteProperty(globalThis, analyzerDisposeKey);
	Reflect.deleteProperty(globalThis, jobRegistrationKey);
	Reflect.deleteProperty(globalThis, manifestContractKey);
	Reflect.deleteProperty(globalThis, lenientConfigKey);
	(globalThis as Record<string, unknown>).__reelvaultPluginDisableFails = undefined;
	await Promise.all(temporaryDirectories.splice(0).map(async (directory) => await removeTree(directory)));
});

describe("plugin loader lifecycle", () => {
	test("loads, reloads, and unloads one isolated plugin scope", async () => {
		const { loader, registry } = await createLoaderFixture();

		await loader.load("lifecycle");
		expect(registry.get("org.reelvault.lifecycle")?.state).toBe("enabled");

		await loader.reloadPlugin("org.reelvault.lifecycle");
		expect(registry.get("org.reelvault.lifecycle")?.state).toBe("enabled");

		await loader.unloadPlugin("org.reelvault.lifecycle");
		expect(registry.get("org.reelvault.lifecycle")).toBeUndefined();
		expect(registry.getProvider("lifecycle-provider")).toBeUndefined();
		expect(registry.getSubtitleProvider("lifecycle-subtitle-provider")).toBeUndefined();
		expect(lifecycleEvents()).toEqual([
			"initialize",
			"subtitle-initialize",
			"enable",
			"event:enabled",
			"event:disabled",
			"disable",
			"subtitle-dispose",
			"dispose",
			"unload",
			"initialize",
			"subtitle-initialize",
			"enable",
			"event:enabled",
			"event:disabled",
			"disable",
			"subtitle-dispose",
			"dispose",
			"unload",
		]);
	});

	test("exposes the runtime contributions of a loaded plugin and forgets them on unload", async () => {
		const { loader } = await createLoaderFixture();

		await loader.load("lifecycle");

		expect(loader.getRuntimeContributions("org.reelvault.lifecycle")).toEqual({
			routes: [],
			events: ["plugin.enabled", "plugin.disabled"],
			jobs: [],
			operations: [],
			providers: [
				{ id: "lifecycle-provider", kind: "metadata" },
				{ id: "lifecycle-subtitle-provider", kind: "subtitle" },
			],
		});

		await loader.unloadPlugin("org.reelvault.lifecycle");
		expect(loader.getRuntimeContributions("org.reelvault.lifecycle")).toBeUndefined();
	});

	test("re-runs setup against the freshly installed module graph on reload", async () => {
		const pluginsDirectory = await mkdtemp(join(tmpdir(), "reelvault-plugins-"));
		temporaryDirectories.push(pluginsDirectory);
		const pluginDirectory = join(pluginsDirectory, "reloadable");
		await mkdir(pluginDirectory, { recursive: true });
		await write(
			join(pluginDirectory, "plugin.json"),
			JSON.stringify({
				id: "org.reelvault.reloadable",
				name: "Reloadable fixture",
				version: "1.0.0",
				entry: "./index.mjs",
				capabilities: ["eventHandler"],
			}),
		);
		await write(join(pluginDirectory, "value.mjs"), 'export const value = "v1";\n');
		await write(
			join(pluginDirectory, "index.mjs"),
			`import { value } from "./value.mjs";
const events = globalThis.${reloadKey} ??= [];
export default { async setup() { events.push(value); } };
`,
		);

		const registry = new PluginRegistry();
		const config: Pick<PluginConfig, "load"> = { load: async () => ({}) };
		const loader = new PluginLoader(config as PluginConfig, registry, pluginsDirectory);

		await loader.load("reloadable");
		await write(join(pluginDirectory, "value.mjs"), 'export const value = "v2";\n');
		await loader.reloadPlugin("org.reelvault.reloadable");

		expect((globalThis as Record<string, unknown>)[reloadKey]).toEqual(["v1", "v2"]);
	});
});

describe("plugin loader stored configuration", () => {
	test("loads a plugin whose required field has no default and whose stored config is empty", async () => {
		const pluginsDirectory = await mkdtemp(join(tmpdir(), "reelvault-plugins-"));
		temporaryDirectories.push(pluginsDirectory);
		const pluginDirectory = join(pluginsDirectory, "needs-key");
		await mkdir(pluginDirectory, { recursive: true });
		await write(
			join(pluginDirectory, "plugin.json"),
			JSON.stringify({
				id: "org.reelvault.needs-key",
				name: "Needs key fixture",
				version: "1.0.0",
				entry: "./index.mjs",
				capabilities: ["eventHandler"],
			}),
		);
		await write(
			join(pluginDirectory, "index.mjs"),
			`import { defineConfig, field } from "${SDK_CONFIG_MODULE}";
export default {
  config: defineConfig({
    apiKey: field.secret({ label: "API key", required: true }),
    retries: field.number({ label: "Retries", default: 2, min: 0, max: 5 }),
  }),
  async setup(host) {
    globalThis.${lenientConfigKey} = { ...host.config };
  },
};
`,
		);

		const registry = new PluginRegistry();
		const config: Pick<PluginConfig, "load"> = { load: async () => ({}) };
		const loader = new PluginLoader(config as PluginConfig, registry, pluginsDirectory);

		await loader.load("needs-key");

		expect(registry.get("org.reelvault.needs-key")?.state).toBe("enabled");
		const captured = (globalThis as Record<string, unknown>)[lenientConfigKey] as Record<string, unknown>;
		expect(captured.apiKey).toBeUndefined();
		expect(captured.retries).toBe(2);

		await loader.unloadPlugin("org.reelvault.needs-key");
	});
});

describe("plugin loader seasonal event overrides", () => {
	async function loadOverrideFixture(eventOverride: string): Promise<PluginRegistry> {
		const pluginsDirectory = await mkdtemp(join(tmpdir(), "reelvault-plugins-"));
		temporaryDirectories.push(pluginsDirectory);
		const pluginDirectory = join(pluginsDirectory, "seasonal");
		await mkdir(pluginDirectory, { recursive: true });
		await write(
			join(pluginDirectory, "plugin.json"),
			JSON.stringify({
				id: "org.reelvault.seasonal",
				name: "Seasonal fixture",
				version: "1.0.0",
				entry: "./index.mjs",
				capabilities: ["storage"],
			}),
		);
		await write(join(pluginDirectory, "index.mjs"), "export default { async setup() {} };\n");
		await write(
			join(pluginDirectory, "ui.json"),
			JSON.stringify({
				name: "Seasonal fixture",
				version: "1.0.0",
				seasonalEventOverrideField: "eventOverride",
				seasonalEvents: [
					{ id: "christmas", name: "Christmas", from: "12-01", to: "12-26", decorations: [] },
					{ id: "halloween", name: "Halloween", from: "10-01", to: "11-01", decorations: [] },
				],
			}),
		);

		const registry = new PluginRegistry();
		const config: Pick<PluginConfig, "load"> = { load: async () => ({ eventOverride }) };
		const loader = new PluginLoader(config as PluginConfig, registry, pluginsDirectory);
		await loader.load("seasonal");

		return registry;
	}

	test("offers only the chosen event all year while the override setting names one", async () => {
		const registry = await loadOverrideFixture("halloween");
		const manifest = registry.getUiManifestsForRole(false, undefined, new Date(2026, 11, 20))["org.reelvault.seasonal"];

		expect((manifest?.seasonalEvents ?? []).map((event) => event.id)).toEqual(["halloween"]);
	});

	test("follows the dates for auto and hides every event for none", async () => {
		const automatic = await loadOverrideFixture("auto");
		const none = await loadOverrideFixture("none");
		const today = new Date(2026, 11, 20);

		expect(
			(automatic.getUiManifestsForRole(false, undefined, today)["org.reelvault.seasonal"]?.seasonalEvents ?? []).map((event) => event.id),
		).toEqual(["christmas"]);
		expect(none.getUiManifestsForRole(false, undefined, today)["org.reelvault.seasonal"]?.seasonalEvents).toEqual([]);
	});
});

describe("plugin loader auth providers", () => {
	test("unloading a plugin removes its registered auth providers", async () => {
		const pluginsDirectory = await mkdtemp(join(tmpdir(), "reelvault-plugins-"));
		temporaryDirectories.push(pluginsDirectory);
		const pluginDirectory = join(pluginsDirectory, "identity");
		await mkdir(pluginDirectory, { recursive: true });
		await write(
			join(pluginDirectory, "plugin.json"),
			JSON.stringify({
				id: "org.reelvault.identity",
				name: "Identity fixture",
				version: "1.0.0",
				entry: "./index.mjs",
				capabilities: ["authProvider"],
			}),
		);
		await write(
			join(pluginDirectory, "index.mjs"),
			`export default { async setup(host) { await host.authProviders.register({ id: "loader-ldap", displayName: "LDAP", authenticate: async () => null }); } };\n`,
		);

		const registry = new PluginRegistry();
		const config: Pick<PluginConfig, "load"> = { load: async () => ({}) };
		const loader = new PluginLoader(config as PluginConfig, registry, pluginsDirectory);

		try {
			await loader.load("identity");
			expect(pluginAuthProviderBus.get("loader-ldap")?.pluginId).toBe("org.reelvault.identity");

			await loader.unloadPlugin("org.reelvault.identity");
			expect(pluginAuthProviderBus.get("loader-ldap")).toBeUndefined();
		} finally {
			pluginAuthProviderBus.offPlugin("org.reelvault.identity");
		}
	});
});

describe("plugin loader lifecycle: resource cleanup after a failed disable", () => {
	test("cleans up registered resources even when onDisable fails", async () => {
		const { loader, registry } = await createLoaderFixture();
		await loader.load("lifecycle");
		(globalThis as Record<string, unknown>).__reelvaultPluginDisableFails = true;

		await expect(loader.unloadPlugin("org.reelvault.lifecycle")).rejects.toMatchObject({
			category: "internal",
			code: "plugin.lifecycle_failed",
		});
		expect(registry.get("org.reelvault.lifecycle")).toBeUndefined();
		expect(registry.getProvider("lifecycle-provider")).toBeUndefined();
		expect(registry.getSubtitleProvider("lifecycle-subtitle-provider")).toBeUndefined();
		expect(lifecycleEvents()).toEqual([
			"initialize",
			"subtitle-initialize",
			"enable",
			"event:enabled",
			"event:disabled",
			"disable",
			"subtitle-dispose",
			"dispose",
			"unload",
		]);
	});

	test("namespaces scheduled task ids that start with the plugin id so reload can reclaim them", async () => {
		const pluginsDirectory = await mkdtemp(join(tmpdir(), "reelvault-plugins-"));
		temporaryDirectories.push(pluginsDirectory);
		const pluginDirectory = join(pluginsDirectory, "tasks");
		await mkdir(pluginDirectory, { recursive: true });
		await write(
			join(pluginDirectory, "plugin.json"),
			JSON.stringify({
				id: "org.reelvault.tasks",
				name: "Tasks fixture",
				version: "1.0.0",
				entry: "./index.mjs",
				capabilities: ["jobs"],
			}),
		);
		// The task id starts with the plugin id (no colon) — the old cleanup prefix
		// match missed it, so reload hit a duplicate-worker ConflictError.
		await write(
			join(pluginDirectory, "index.mjs"),
			`export default {
  async setup(host) {
    await host.tasks.register({
      id: "org.reelvault.tasks.cleanup",
      name: "cleanup",
      defaultTriggers: [],
      run: async () => undefined,
    });
  },
};
`,
		);

		const registry = new PluginRegistry();
		const config: Pick<PluginConfig, "load"> = { load: async () => ({}) };
		const loader = new PluginLoader(config as PluginConfig, registry, pluginsDirectory);

		await loader.load("tasks");
		await expect(loader.reloadPlugin("org.reelvault.tasks")).resolves.toBeUndefined();
		await loader.unloadPlugin("org.reelvault.tasks");
		expect(registry.get("org.reelvault.tasks")).toBeUndefined();
	});

	test("loads jobs and tasks under server-owned ids, reports them in status, and reclaims both on unload", async () => {
		const pluginsDirectory = await mkdtemp(join(tmpdir(), "reelvault-plugins-"));
		temporaryDirectories.push(pluginsDirectory);
		const pluginDirectory = join(pluginsDirectory, "registered-workers");
		const pluginId = "org.reelvault.registered-workers";
		await mkdir(pluginDirectory, { recursive: true });
		await write(
			join(pluginDirectory, "plugin.json"),
			JSON.stringify({
				id: pluginId,
				name: "Registered workers fixture",
				version: "1.0.0",
				entry: "./index.mjs",
				capabilities: ["jobs"],
			}),
		);
		await write(
			join(pluginDirectory, "index.mjs"),
			`export default {
  async setup(host) {
    const job = await host.jobs.register({
      title: "Nightly cleanup",
      triggers: [{ type: "daily", timeOfDay: "03:00" }],
      handler: async () => "cleaned",
    });
    await host.tasks.register({
      defaultTriggers: [{ type: "interval", intervalMinutes: 30 }],
      run: async () => "refreshed",
    });
    globalThis.${jobRegistrationKey} = { id: job.id, name: job.name, triggerIds: [...job.triggerIds] };
  },
};
`,
		);

		const registry = new PluginRegistry();
		const config: Pick<PluginConfig, "load"> = { load: async () => ({}) };
		const loader = new PluginLoader(config as PluginConfig, registry, pluginsDirectory);

		await loader.load("registered-workers");
		try {
			expect((globalThis as Record<string, unknown>)[jobRegistrationKey]).toEqual({
				id: `${pluginId}:job-1`,
				name: "job-1",
				triggerIds: ["trigger-1"],
			});
			expect(registry.getStatuses().find((status) => status.id === pluginId)?.jobs).toBe(2);
			expect(loader.getRuntimeContributions(pluginId)?.jobs).toEqual(["job-1", "task-1"]);
			const definitions = workerService.getDefinitions().filter((definition) => definition.id.startsWith(`${pluginId}:`));
			expect(definitions.map((definition) => definition.id)).toEqual([`${pluginId}:job-1`, `${pluginId}:task-1`]);
			expect(definitions[1]?.defaultTriggers).toEqual([{ id: "trigger-2", type: "interval", intervalMinutes: 30 }]);

			await loader.unloadPlugin(pluginId);
			expect(
				workerService
					.getDefinitions()
					.filter((definition) => definition.id.startsWith(`${pluginId}:`))
					.map((definition) => definition.id),
			).toEqual([]);
		} finally {
			if (registry.get(pluginId)) await loader.unloadPlugin(pluginId);
		}
	});
});

describe("plugin loader lifecycle: unload after a partial setup failure", () => {
	test("calls onUnload when setup fails partway through loading", async () => {
		const pluginsDirectory = await mkdtemp(join(tmpdir(), "reelvault-plugins-"));
		temporaryDirectories.push(pluginsDirectory);
		const pluginDirectory = join(pluginsDirectory, "fail-unload");
		await mkdir(pluginDirectory, { recursive: true });
		await write(
			join(pluginDirectory, "plugin.json"),
			JSON.stringify({
				id: "org.reelvault.fail-unload",
				name: "Fail unload fixture",
				version: "1.0.0",
				entry: "./index.mjs",
				capabilities: ["eventHandler"],
			}),
		);
		await write(
			join(pluginDirectory, "index.mjs"),
			`import { DomainError } from "${DOMAIN_ERRORS_MODULE}";
const events = globalThis.${failUnloadKey} ??= [];
export default {
  async setup() { events.push("setup"); throw new DomainError("internal", "setup failed", { code: "plugin.load_failed" }); },
  onUnload() { events.push("unload"); },
};
`,
		);

		const registry = new PluginRegistry();
		const config: Pick<PluginConfig, "load"> = { load: async () => ({}) };
		const loader = new PluginLoader(config as PluginConfig, registry, pluginsDirectory);

		await expect(loader.load("fail-unload")).rejects.toMatchObject({ category: "internal", code: "plugin.load_failed" });
		expect((globalThis as Record<string, unknown>)[failUnloadKey]).toEqual(["setup", "unload"]);
		expect(registry.get("org.reelvault.fail-unload")).toBeUndefined();
	});

	test("disposes media analyzers on unload", async () => {
		const pluginsDirectory = await mkdtemp(join(tmpdir(), "reelvault-plugins-"));
		temporaryDirectories.push(pluginsDirectory);
		const pluginDirectory = join(pluginsDirectory, "analyzer");
		await mkdir(pluginDirectory, { recursive: true });
		await write(
			join(pluginDirectory, "plugin.json"),
			JSON.stringify({
				id: "org.reelvault.analyzer",
				name: "Analyzer fixture",
				version: "1.0.0",
				entry: "./index.mjs",
				capabilities: ["mediaAnalyzer"],
			}),
		);
		await write(
			join(pluginDirectory, "index.mjs"),
			`const events = globalThis.${analyzerDisposeKey} ??= [];
export default {
  async setup(host) {
    await host.media.registerAnalyzer({
      id: "org.reelvault.analyzer-x",
      name: "Analyzer X",
      version: "1.0.0",
      analyze: () => ({}),
      dispose: () => { events.push("dispose"); },
    });
  },
};
`,
		);

		const registry = new PluginRegistry();
		const config: Pick<PluginConfig, "load"> = { load: async () => ({}) };
		const loader = new PluginLoader(config as PluginConfig, registry, pluginsDirectory);

		await loader.load("analyzer");
		await loader.unloadPlugin("org.reelvault.analyzer");
		expect((globalThis as Record<string, unknown>)[analyzerDisposeKey]).toEqual(["dispose"]);
	});

	test("rejects a path-traversal plugin identifier before touching disk", async () => {
		const { loader } = await createLoaderFixture();

		await expect(loader.load("../../tmp/evil")).rejects.toMatchObject({ category: "validation", code: "plugin.invalid_identifier" });
		await expect(loader.load(".hidden")).rejects.toMatchObject({ category: "validation", code: "plugin.invalid_identifier" });
		await expect(loader.load("a/b")).rejects.toMatchObject({ category: "validation", code: "plugin.invalid_identifier" });
	});

	test("rejects an invalid scheduled plugin job before it reaches the queue", async () => {
		const { loader, registry } = await createInvalidScheduleLoaderFixture();

		await expect(loader.load("invalid-schedule")).rejects.toMatchObject({ category: "validation", code: "worker.cron_invalid" });
		expect(registry.get("org.reelvault.invalid-schedule")).toBeUndefined();
		expect(registry.getFailedStatuses()).toMatchObject([{ id: "org.reelvault.invalid-schedule", state: "failed", failurePhase: "setup" }]);
	});
});

describe("plugin loader lifecycle: provider initialization failure", () => {
	test("a plugin that fails during provider initialization keeps its config definition", async () => {
		const pluginsDirectory = await mkdtemp(join(tmpdir(), "reelvault-plugins-"));
		temporaryDirectories.push(pluginsDirectory);
		const pluginDirectory = join(pluginsDirectory, "unconfigured");
		await mkdir(pluginDirectory, { recursive: true });
		await write(
			join(pluginDirectory, "plugin.json"),
			JSON.stringify({
				id: "org.reelvault.unconfigured",
				name: "Unconfigured fixture",
				version: "1.0.0",
				entry: "./index.mjs",
				capabilities: ["metadataProvider"],
			}),
		);
		await write(
			join(pluginDirectory, "index.mjs"),
			`import { DomainError } from "${DOMAIN_ERRORS_MODULE}";
export default {
  config: {
    fields: {},
    descriptors: [{ name: "accessToken", type: "secret", label: "Access token", required: true }],
    parse: (value) => value,
  },
  async setup(host) {
    await host.providers.register({
      id: "unconfigured-provider",
      name: "Unconfigured provider",
      version: "1.0.0",
      initialize() { throw new DomainError("validation", "requires an access token", { code: "plugin.config_invalid" }); },
      async search() { return []; },
      async getDetails() { return null; },
      async getSeasonDetails() { return null; },
      async getEpisodeDetails() { return null; },
    });
  },
};
`,
		);

		const registry = new PluginRegistry();
		const config: Pick<PluginConfig, "load"> = { load: async () => ({}) };
		const loader = new PluginLoader(config as PluginConfig, registry, pluginsDirectory);

		await expect(loader.load("unconfigured")).rejects.toMatchObject({ category: "validation", code: "plugin.config_invalid" });
		expect(registry.get("org.reelvault.unconfigured")).toBeUndefined();
		expect(registry.getFailedStatuses()).toMatchObject([
			{ id: "org.reelvault.unconfigured", state: "failed", errorCode: "plugin.config_invalid" },
		]);
		expect(registry.getConfigDefinition("org.reelvault.unconfigured")?.descriptors).toEqual([
			{ name: "accessToken", type: "secret", label: "Access token", required: true },
		]);
	});
});

describe("plugin loader lifecycle: disabled plugin in the lockfile", () => {
	test("loadAll skips a plugin disabled in the lockfile and a direct load succeeds after re-enable", async () => {
		const { loader, registry, pluginsDirectory } = await createLoaderFixture();
		// Simulate a plugin disabled via the admin API before a restart.
		await writeLifecycleLockfile(pluginsDirectory, { disabled: true });

		await loader.loadAll();
		expect(registry.get("org.reelvault.lifecycle")).toBeUndefined();

		// The enable flow clears the flag first, then loads directly — that path
		// must keep working for installer-managed plugins.
		await loader.load("lifecycle");
		expect(registry.get("org.reelvault.lifecycle")?.state).toBe("enabled");
	});

	test("a second loadAll keeps an enabled plugin loaded without running its setup again", async () => {
		const { loader, registry } = await createLoaderFixture();

		await loader.loadAll();
		expect(registry.get("org.reelvault.lifecycle")?.state).toBe("enabled");
		expect(lifecycleEvents()).toEqual(["initialize", "subtitle-initialize", "enable", "event:enabled"]);

		await loader.loadAll();

		expect(registry.get("org.reelvault.lifecycle")?.state).toBe("enabled");
		expect(lifecycleEvents()).toEqual(["initialize", "subtitle-initialize", "enable", "event:enabled"]);
	});

	test("preserves the configuration phase when loading fails before module import", async () => {
		const pluginsDirectory = await mkdtemp(join(tmpdir(), "reelvault-plugins-"));
		temporaryDirectories.push(pluginsDirectory);
		const pluginDirectory = join(pluginsDirectory, "broken-config");
		await mkdir(pluginDirectory, { recursive: true });
		await write(
			join(pluginDirectory, "plugin.json"),
			JSON.stringify({
				id: "org.reelvault.broken-config",
				name: "Broken config fixture",
				version: "1.0.0",
				entry: "./index.mjs",
				capabilities: ["eventHandler"],
			}),
		);

		const configError = new Error("Configuration is invalid");
		const registry = new PluginRegistry();
		const config: Pick<PluginConfig, "load"> = {
			load: () => Promise.reject(configError),
		};
		const loader = new PluginLoader(config as PluginConfig, registry, pluginsDirectory);

		await expect(loader.load("broken-config")).rejects.toBe(configError);
		expect(registry.getFailedStatuses()).toMatchObject([{ id: "org.reelvault.broken-config", state: "failed", failurePhase: "config" }]);
	});
});

describe("plugin loader lifecycle: invalid plugin.json manifest", () => {
	test("a package with an invalid plugin.json is listed as a manifest failure under its directory name", async () => {
		const pluginsDirectory = await mkdtemp(join(tmpdir(), "reelvault-plugins-"));
		temporaryDirectories.push(pluginsDirectory);
		await mkdir(join(pluginsDirectory, "no-manifest"), { recursive: true });
		await write(join(pluginsDirectory, "no-manifest", "plugin.json"), JSON.stringify({ name: "Nameless", version: "1.0.0" }));
		const registry = new PluginRegistry();
		const config: Pick<PluginConfig, "load"> = { load: async () => ({}) };
		const loader = new PluginLoader(config as PluginConfig, registry, pluginsDirectory);

		await expect(loader.load("no-manifest")).rejects.toMatchObject({
			category: "validation",
			code: "plugin.field_not_string",
			params: { field: "id" },
		});

		expect(registry.getFailedStatuses()).toMatchObject([
			{ id: "no-manifest", state: "failed", failurePhase: "manifest", errorCode: "plugin.manifest_invalid" },
		]);

		// Fixing the package and retrying clears the stale entry.
		await write(
			join(pluginsDirectory, "no-manifest", "plugin.json"),
			JSON.stringify({ id: "org.reelvault.fixed", name: "Fixed", version: "1.0.0", entry: "./index.mjs", capabilities: ["eventHandler"] }),
		);
		await write(join(pluginsDirectory, "no-manifest", "index.mjs"), "export default { setup: async () => undefined };\n");
		await loader.load("no-manifest");

		expect(registry.getFailedStatuses()).toEqual([]);
	});
});

describe("plugin loader integrity", () => {
	test("refuses a package whose bytes no longer match its lockfile record and never runs its setup", async () => {
		const { pluginsDirectory } = await createLoaderFixture();
		await writeLifecycleLockfile(pluginsDirectory);
		// Edited after install: one appended comment is enough to change the tree hash.
		const entry = join(pluginsDirectory, "lifecycle", "index.mjs");
		await write(entry, `${await Bun.file(entry).text()}\n// tampered after install\n`);
		const lockfileBefore = await Bun.file(join(pluginsDirectory, "plugins.lock.json")).text();
		const { loader, registry, issues, verified } = createIntegrityLoader(pluginsDirectory);

		await expect(loader.load("lifecycle")).rejects.toMatchObject({ category: "validation", code: "plugin.integrity_mismatch" });

		expect(registry.get("org.reelvault.lifecycle")).toBeUndefined();
		expect(registry.getFailedStatuses()).toMatchObject([
			{ id: "org.reelvault.lifecycle", state: "failed", errorCode: "plugin.integrity_mismatch" },
		]);
		expect(lifecycleEvents()).toEqual([]);
		expect([...issues]).toEqual(["org.reelvault.lifecycle"]);
		expect([...verified]).toEqual([]);
		// The refusal leaves the recorded integrity untouched.
		expect(await Bun.file(join(pluginsDirectory, "plugins.lock.json")).text()).toBe(lockfileBefore);
	});

	test("loads a package matching its lockfile record and marks it verified", async () => {
		const { pluginsDirectory } = await createLoaderFixture();
		await writeLifecycleLockfile(pluginsDirectory);
		const { loader, registry, issues, verified } = createIntegrityLoader(pluginsDirectory);
		issues.add("org.reelvault.lifecycle");

		await loader.load("lifecycle");

		expect(registry.get("org.reelvault.lifecycle")?.state).toBe("enabled");
		expect([...issues]).toEqual([]);
		expect([...verified]).toEqual(["org.reelvault.lifecycle"]);
	});

	test("loads a dropped-in package that has no lockfile record", async () => {
		const { pluginsDirectory } = await createLoaderFixture();
		const { loader, registry, issues, verified } = createIntegrityLoader(pluginsDirectory);

		await loader.load("lifecycle");

		expect(registry.get("org.reelvault.lifecycle")?.state).toBe("enabled");
		expect([...issues]).toEqual([]);
		expect([...verified]).toEqual([]);
	});
});

/** Writes the lifecycle fixture's lockfile record with the package's real integrity, as an install would. */
async function writeLifecycleLockfile(pluginsDirectory: string, options: { disabled?: boolean } = {}): Promise<void> {
	const integrity = await calculateDirectoryIntegrityWithSymlinkCheck(join(pluginsDirectory, "lifecycle"));
	await write(
		join(pluginsDirectory, "plugins.lock.json"),
		JSON.stringify({
			version: 1,
			plugins: {
				"org.reelvault.lifecycle": {
					directory: "lifecycle",
					integrity,
					installedAt: "2026-09-20T00:00:00.000Z",
					source: "fixture",
					version: "1.0.0",
					...(options.disabled === true ? { disabled: true } : {}),
				},
			},
		}),
	);
}

function createIntegrityLoader(pluginsDirectory: string): {
	loader: PluginLoader;
	registry: PluginRegistry;
	issues: Set<string>;
	verified: Set<string>;
} {
	const issues = new Set<string>();
	const verified = new Set<string>();
	const registry = new PluginRegistry();
	const config: Pick<PluginConfig, "load"> = { load: async () => ({}) };
	const loader = new PluginLoader(config as PluginConfig, registry, pluginsDirectory, undefined, { issues, verified });

	return { loader, registry, issues, verified };
}

async function createLoaderFixture(): Promise<{ loader: PluginLoader; registry: PluginRegistry; pluginsDirectory: string }> {
	const pluginsDirectory = await mkdtemp(join(tmpdir(), "reelvault-plugins-"));
	temporaryDirectories.push(pluginsDirectory);
	const pluginDirectory = join(pluginsDirectory, "lifecycle");
	await mkdir(pluginDirectory, { recursive: true });
	await write(
		join(pluginDirectory, "plugin.json"),
		JSON.stringify({
			id: "org.reelvault.lifecycle",
			name: "Lifecycle fixture",
			version: "1.0.0",
			entry: "./index.mjs",
			capabilities: ["metadataProvider", "subtitleProvider", "eventHandler"],
		}),
	);
	await write(join(pluginDirectory, "index.mjs"), pluginModuleSource());

	const registry = new PluginRegistry();
	const config: Pick<PluginConfig, "load"> = { load: async () => ({}) };

	return { loader: new PluginLoader(config as PluginConfig, registry, pluginsDirectory), registry, pluginsDirectory };
}

async function createVersionedPluginFixture(
	directoryName: string,
	manifest: PluginManifest,
	entrySource = "export default { setup: async () => undefined };\n",
	extraFiles: Record<string, string> = {},
): Promise<{ loader: PluginLoader; registry: PluginRegistry; pluginDirectory: string }> {
	const pluginsDirectory = await mkdtemp(join(tmpdir(), "reelvault-plugins-"));
	temporaryDirectories.push(pluginsDirectory);
	const pluginDirectory = join(pluginsDirectory, directoryName);
	await mkdir(pluginDirectory, { recursive: true });
	await write(join(pluginDirectory, "plugin.json"), JSON.stringify(manifest));
	await write(join(pluginDirectory, "index.mjs"), entrySource);
	for (const [name, contents] of Object.entries(extraFiles)) await write(join(pluginDirectory, name), contents);
	const registry = new PluginRegistry();
	const config: Pick<PluginConfig, "load"> = { load: async () => ({}) };

	return { loader: new PluginLoader(config as PluginConfig, registry, pluginsDirectory), registry, pluginDirectory };
}

async function createInvalidScheduleLoaderFixture(): Promise<{ loader: PluginLoader; registry: PluginRegistry }> {
	const pluginsDirectory = await mkdtemp(join(tmpdir(), "reelvault-plugins-"));
	temporaryDirectories.push(pluginsDirectory);
	const pluginDirectory = join(pluginsDirectory, "invalid-schedule");
	await mkdir(pluginDirectory, { recursive: true });
	await write(
		join(pluginDirectory, "plugin.json"),
		JSON.stringify({
			id: "org.reelvault.invalid-schedule",
			name: "Invalid schedule fixture",
			version: "1.0.0",
			entry: "./index.mjs",
			capabilities: ["jobs"],
		}),
	);
	await write(
		join(pluginDirectory, "index.mjs"),
		`export default {
  async setup(host) {
    await host.jobs.register({ name: "refresh", schedule: { cron: "0 24 * * *" }, handler() {} });
  }
};
`,
	);

	const registry = new PluginRegistry();
	const config: Pick<PluginConfig, "load"> = { load: async () => ({}) };

	return { loader: new PluginLoader(config as PluginConfig, registry, pluginsDirectory), registry };
}

function lifecycleEvents(): string[] {
	return ((globalThis as Record<string, unknown>)[lifecycleKey] ?? []) as string[];
}

function pluginModuleSource(): string {
	return `import { DomainError } from "${DOMAIN_ERRORS_MODULE}";
const events = globalThis.${lifecycleKey} ??= [];

export default {
  async setup(host) {
		host.events.on("plugin.enabled", ({ pluginId }) => {
		  if (pluginId === "org.reelvault.lifecycle") events.push("event:enabled");
		});
		host.events.on("plugin.disabled", ({ pluginId }) => {
		  if (pluginId === "org.reelvault.lifecycle") events.push("event:disabled");
		});
    await host.providers.register({
      id: "lifecycle-provider",
      name: "Lifecycle provider",
      version: "1.0.0",
      initialize() { events.push("initialize"); },
      dispose() { events.push("dispose"); },
      async search() { return []; },
      async getDetails() { return null; },
      async getSeasonDetails() { return null; },
      async getEpisodeDetails() { return null; }
    });
    await host.subtitles.register({
      id: "lifecycle-subtitle-provider",
      name: "Lifecycle subtitle provider",
      version: "1.0.0",
      initialize() { events.push("subtitle-initialize"); },
      dispose() { events.push("subtitle-dispose"); },
      async search() { return []; },
      async download() { return null; }
    });
  },
  onEnable() { events.push("enable"); },
  onDisable() {
    events.push("disable");
    if (globalThis.__reelvaultPluginDisableFails) throw new DomainError("internal", "disable failed", { code: "plugin.lifecycle_failed" });
  },
  onUnload() { events.push("unload"); }
};`;
}

describe("plugin loader manifest contract reporting", () => {
	const entrySource = `const seen = globalThis.${manifestContractKey} ??= [];
export default { async setup(host) { seen.push([host.apiVersion, [...host.capabilities]]); } };
`;

	test("a plugin whose manifest omits apiVersion sees version 1 and its declared capabilities", async () => {
		const manifest = {
			id: "org.reelvault.v1-reporting",
			name: "V1 reporting fixture",
			version: "1.0.0",
			entry: "./index.mjs",
			capabilities: ["eventHandler", "storage"],
		} satisfies PluginManifest;
		const { loader, registry } = await createVersionedPluginFixture("v1-reporting", manifest, entrySource);

		await loader.load("v1-reporting");

		expect(registry.get("org.reelvault.v1-reporting")?.state).toBe("enabled");
		expect(manifestContractEvents()).toEqual([[1, ["eventHandler", "storage"]]]);
	});

	test("a v2 plugin sees version 2 and only the capabilities its manifest declares", async () => {
		const manifest = {
			id: "org.reelvault.v2-reporting",
			name: "V2 reporting fixture",
			version: "1.0.0",
			entry: "./index.mjs",
			capabilities: ["eventHandler"],
			apiVersion: 2,
			permissions: [{ name: "eventHandler", reason: "observe library events" }],
		} satisfies PluginManifest;
		const { loader, registry } = await createVersionedPluginFixture("v2-reporting", manifest, entrySource);
		await pluginGrantsService.approve(consentFromManifest(manifest), "admin-1");

		await loader.load("v2-reporting");

		expect(registry.get("org.reelvault.v2-reporting")?.state).toBe("enabled");
		expect(manifestContractEvents()).toEqual([[2, ["eventHandler"]]]);
	});
});

function manifestContractEvents(): unknown {
	return (globalThis as Record<string, unknown>)[manifestContractKey] ?? [];
}

describe("plugin loader consent enforcement", () => {
	test("loads a v2 manifest whose isolation and permissions the host supports", async () => {
		const manifest = {
			id: "org.reelvault.v2",
			name: "V2 fixture",
			version: "1.0.0",
			entry: "./index.mjs",
			capabilities: ["eventHandler", "httpFetch"],
			apiVersion: 2,
			isolation: "in-process",
			permissions: [
				{ name: "eventHandler", reason: "observe library events" },
				{ name: "httpFetch", reason: "fetch artwork from the declared host" },
			],
			hosts: ["https://api.example.com"],
			quotas: { httpRequestsPerMinute: 60, storageBytes: 4096 },
			checksum: `sha256-${"a".repeat(64)}`,
			signature: "b".repeat(64),
		} satisfies PluginManifest;
		const { loader, registry } = await createVersionedPluginFixture("v2", manifest);
		await pluginGrantsService.approve(consentFromManifest(manifest), "admin-1");

		await loader.load("v2");

		expect(registry.get("org.reelvault.v2")?.state).toBe("enabled");
		expect(await pluginGrantsService.findByPluginId("org.reelvault.v2")).toMatchObject({
			capabilities: ["eventHandler", "httpFetch"],
			approvedBy: "admin-1",
			legacy: false,
			revokedAt: null,
		});
	});

	test("does not enable a v2 plugin that has no grant", async () => {
		const manifest = {
			id: "org.reelvault.no-consent",
			name: "No consent fixture",
			version: "1.0.0",
			entry: "./index.mjs",
			capabilities: ["eventHandler"],
			apiVersion: 2,
			permissions: [{ name: "eventHandler", reason: "observe library events" }],
		} satisfies PluginManifest;
		const { loader, registry } = await createVersionedPluginFixture("no-consent", manifest);

		await expect(loader.load("no-consent")).rejects.toMatchObject({
			category: "validation",
			code: "plugin.consent_required",
		});
		expect(registry.get("org.reelvault.no-consent")).toBeUndefined();
		expect(registry.getFailedStatuses()).toMatchObject([
			{ id: "org.reelvault.no-consent", state: "failed", errorCode: "plugin.consent_required" },
		]);
	});

	test("revokes a v2 grant whose hash no longer matches the manifest", async () => {
		const granted = {
			id: "org.reelvault.stale-consent",
			name: "Stale consent fixture",
			version: "1.0.0",
			entry: "./index.mjs",
			capabilities: ["eventHandler"],
			apiVersion: 2,
			permissions: [{ name: "eventHandler", reason: "observe library events" }],
		} satisfies PluginManifest;
		await pluginGrantsService.approve(consentFromManifest(granted), "admin-1");
		const manifest = {
			...granted,
			permissions: [{ name: "eventHandler", reason: "moderate incoming library events" }],
		} satisfies PluginManifest;
		const { loader, registry } = await createVersionedPluginFixture("stale-consent", manifest);

		await expect(loader.load("stale-consent")).rejects.toMatchObject({
			category: "validation",
			code: "plugin.consent_required",
		});
		expect(registry.get("org.reelvault.stale-consent")).toBeUndefined();
		const grant = await pluginGrantsService.findByPluginId("org.reelvault.stale-consent");
		expect(grant?.revokedAt).not.toBeNull();
	});

	test("auto-grants a legacy consent to a v1 manifest", async () => {
		const manifest = {
			id: "org.reelvault.v1",
			name: "V1 fixture",
			version: "1.0.0",
			entry: "./index.mjs",
			capabilities: ["eventHandler"],
		} satisfies PluginManifest;
		const { loader, registry } = await createVersionedPluginFixture("v1", manifest);

		await loader.load("v1");

		expect(registry.get("org.reelvault.v1")?.state).toBe("enabled");
		expect(await pluginGrantsService.findByPluginId("org.reelvault.v1")).toMatchObject({
			capabilities: ["eventHandler"],
			approvedBy: "legacy",
			legacy: true,
			revokedAt: null,
		});
	});
});

describe("plugin loader manifest contributions", () => {
	test("loads a v2 manifest whose declared contributions match the runtime", async () => {
		const manifest = {
			id: "org.reelvault.contributions",
			name: "Contributions fixture",
			version: "1.0.0",
			entry: "./index.mjs",
			capabilities: ["eventHandler", "jobs", "httpRoute", "searchHooks", "pluginService"],
			apiVersion: 2,
			permissions: [
				{ name: "eventHandler", reason: "observe library events" },
				{ name: "jobs", reason: "queue refreshes" },
				{ name: "httpRoute", reason: "serve the plugin route" },
				{ name: "searchHooks", reason: "rewrite search queries" },
				{ name: "pluginService", reason: "provide the catalog service" },
			],
			contributes: {
				events: ["library.scan.started"],
				jobs: ["refresh"],
				routes: [{ method: "GET", path: "/items", access: "user" }],
				operations: [{ id: "search.query", phase: "before" }],
				services: [{ id: "example.catalog", version: "1.0.0" }],
			},
		} satisfies PluginManifest;
		const source = `export default {
  async setup(host) {
    await host.jobs.register({ name: "refresh", handler() {} });
    await host.routes.register({ method: "GET", path: "/items", access: "user", handler() { return { body: { ok: true } }; } });
    host.operations.before("search.query", (input) => input);
    host.services.provide({ id: "example.catalog", version: "1.0.0" }, { ping() {} });
    host.events.on("library.scan.started", () => undefined);
  }
};
`;
		const { loader, registry } = await createVersionedPluginFixture("contributions", manifest, source);
		await pluginGrantsService.approve(consentFromManifest(manifest), "admin-1");

		await loader.load("contributions");

		expect(registry.get("org.reelvault.contributions")?.state).toBe("enabled");
		await loader.unloadPlugin("org.reelvault.contributions");
	});

	test("a manifest storage quota reaches the host storage capability", async () => {
		const manifest = {
			id: "org.reelvault.storage-quota",
			name: "Storage quota fixture",
			version: "1.0.0",
			entry: "./index.mjs",
			capabilities: ["storage"],
			apiVersion: 2,
			permissions: [{ name: "storage", reason: "keep a small settings record" }],
			quotas: { storageBytes: 10 },
		} satisfies PluginManifest;
		const source = `export default {
  async setup(host) {
    await host.storage.set("settings", "123456789");
  }
};
`;
		const { loader, registry } = await createVersionedPluginFixture("storage-quota", manifest, source);
		await pluginGrantsService.approve(consentFromManifest(manifest), "admin-1");

		await expect(loader.load("storage-quota")).rejects.toMatchObject({
			category: "validation",
			code: "plugin.storage_quota_exceeded",
		});
		expect(registry.getFailedStatuses()).toMatchObject([
			{ id: "org.reelvault.storage-quota", state: "failed", errorCode: "plugin.storage_quota_exceeded" },
		]);
	});

	test("loads the UI manifest path the manifest declares", async () => {
		const manifest = {
			id: "org.reelvault.ui-path",
			name: "UI path fixture",
			version: "1.0.0",
			entry: "./index.mjs",
			capabilities: ["eventHandler"],
			apiVersion: 2,
			permissions: [{ name: "eventHandler", reason: "observe events" }],
			contributes: { ui: "./ui-alt.json" },
		} satisfies PluginManifest;
		const { loader, registry, pluginDirectory } = await createVersionedPluginFixture("ui-path", manifest, undefined, {
			"ui-alt.json": JSON.stringify({ name: "Alternate UI", version: "1.0.0" }),
		});
		await pluginGrantsService.approve(await consentFromManifestForPlugin(manifest, pluginDirectory), "admin-1");

		await loader.load("ui-path");

		expect(registry.getUiManifest("org.reelvault.ui-path")?.name).toBe("Alternate UI");
		await loader.unloadPlugin("org.reelvault.ui-path");
	});

	test("refuses a v2 manifest whose runtime registration is not declared", async () => {
		const manifest = {
			id: "org.reelvault.contributions-mismatch",
			name: "Contribution mismatch fixture",
			version: "1.0.0",
			entry: "./index.mjs",
			capabilities: ["jobs"],
			apiVersion: 2,
			permissions: [{ name: "jobs", reason: "queue refreshes" }],
			contributes: { jobs: ["declared"] },
		} satisfies PluginManifest;
		const source = `export default {
  async setup(host) {
    await host.jobs.register({ name: "registered", handler() {} });
  }
};
`;
		const { loader, registry } = await createVersionedPluginFixture("contributions-mismatch", manifest, source);
		await pluginGrantsService.approve(consentFromManifest(manifest), "admin-1");

		await expect(loader.load("contributions-mismatch")).rejects.toMatchObject({
			category: "validation",
			code: "plugin.contributions_mismatch",
		});
		expect(registry.getFailedStatuses()).toMatchObject([
			{ id: "org.reelvault.contributions-mismatch", state: "failed", errorCode: "plugin.contributions_mismatch" },
		]);
	});
});

describe("plugin loader v1 field enforcement and UI consent", () => {
	test("refuses a v2 plugin whose ui.json content changed after consent", async () => {
		const manifest = {
			id: "org.reelvault.ui-content",
			name: "UI content fixture",
			version: "1.0.0",
			entry: "./index.mjs",
			capabilities: ["eventHandler"],
			apiVersion: 2,
			permissions: [{ name: "eventHandler", reason: "observe events" }],
		} satisfies PluginManifest;
		const { loader, pluginDirectory } = await createVersionedPluginFixture("ui-content", manifest, undefined, {
			"ui.json": JSON.stringify({ name: "UI", version: "1.0.0" }),
		});
		await pluginGrantsService.approve(await consentFromManifestForPlugin(manifest, pluginDirectory), "admin-1");
		await write(join(pluginDirectory, "ui.json"), JSON.stringify({ name: "Changed UI", version: "1.0.0" }));

		await expect(loader.load("ui-content")).rejects.toMatchObject({ code: "plugin.consent_required" });
	});

	test("declaring hosts on a v1 manifest enforces the declared host list", async () => {
		const manifest = {
			id: "org.reelvault.v1-hosts",
			name: "V1 hosts fixture",
			version: "1.0.0",
			entry: "./index.mjs",
			capabilities: ["httpFetch"],
			hosts: ["https://api.example.com"],
		} satisfies PluginManifest;
		const source = `export default {
  async setup(host) {
    try {
      await host.http.fetch("https://other.example.com/data");
      globalThis.${manifestContractKey} = "allowed";
    } catch (error) {
      globalThis.${manifestContractKey} = error.code;
    }
  }
};
`;
		const { loader } = await createVersionedPluginFixture("v1-hosts", manifest, source);

		await loader.load("v1-hosts");

		expect((globalThis as Record<string, unknown>)[manifestContractKey]).toBe("plugin.http.host_not_declared");
	});

	test("declaring quotas on a v1 manifest enforces the declared storage limit", async () => {
		const manifest = {
			id: "org.reelvault.v1-quota",
			name: "V1 quota fixture",
			version: "1.0.0",
			entry: "./index.mjs",
			capabilities: ["storage"],
			quotas: { storageBytes: 4 },
		} satisfies PluginManifest;
		const source = `export default {
  async setup(host) {
    await host.storage.set("settings", "123456789");
  }
};
`;
		const { loader } = await createVersionedPluginFixture("v1-quota", manifest, source);

		await expect(loader.load("v1-quota")).rejects.toMatchObject({ code: "plugin.storage_quota_exceeded" });
	});
});

describe("plugin loader package support", () => {
	test("refuses a plugin authored for process isolation instead of running it in-process", async () => {
		const manifest = {
			id: "org.reelvault.process-isolated",
			name: "Process fixture",
			version: "1.0.0",
			entry: "./index.mjs",
			capabilities: ["eventHandler"],
			apiVersion: 2,
			isolation: "process",
		} satisfies PluginManifest;
		const { loader, registry } = await createVersionedPluginFixture("process-isolated", manifest);

		await expect(loader.load("process-isolated")).rejects.toMatchObject({
			category: "validation",
			code: "plugin.isolation_unsupported",
		});
		expect(registry.get("org.reelvault.process-isolated")).toBeUndefined();
	});

	test("refuses to boot-load a plugin whose server floor is above the running version", async () => {
		const manifest = {
			id: "org.reelvault.boot-floor",
			name: "Boot floor fixture",
			version: "1.0.0",
			entry: "./index.mjs",
			capabilities: ["eventHandler"],
			minServerVersion: "999.0.0",
		} satisfies PluginManifest;
		const { loader, registry } = await createVersionedPluginFixture("boot-floor", manifest);

		await expect(loader.load("boot-floor")).rejects.toMatchObject({ category: "validation", code: "plugin.server_too_old" });
		expect(registry.get("org.reelvault.boot-floor")).toBeUndefined();
		expect(registry.getFailedStatuses()).toMatchObject([
			{ id: "org.reelvault.boot-floor", state: "failed", errorCode: "plugin.server_too_old" },
		]);
	});
});

describe("plugin loader directory resolution", () => {
	test("prefers the lockfile-recorded directory when duplicates exist", async () => {
		const pluginsDirectory = await mkdtemp(join(tmpdir(), "reelvault-plugins-"));
		temporaryDirectories.push(pluginsDirectory);
		for (const name of ["stale-name", "recorded-name"]) {
			const directory = join(pluginsDirectory, name);
			await mkdir(directory, { recursive: true });
			await write(
				join(directory, "plugin.json"),
				JSON.stringify({ id: "org.reelvault.dupe", name, version: "1.0.0", entry: "./index.mjs", capabilities: ["eventHandler"] }),
			);
			await write(join(directory, "index.mjs"), "export default { setup() {} };\n");
		}
		await write(
			join(pluginsDirectory, "plugins.lock.json"),
			JSON.stringify({
				version: 1,
				plugins: {
					"org.reelvault.dupe": {
						directory: "recorded-name",
						integrity: "sha256-x",
						installedAt: "2026-09-20T00:00:00.000Z",
						source: "test",
						version: "1.0.0",
					},
				},
			}),
		);

		const config: Pick<PluginConfig, "load"> = { load: async () => ({}) };
		const loader = new PluginLoader(config as PluginConfig, new PluginRegistry(), pluginsDirectory);

		expect(await loader.findDirectoryNameForPluginId("org.reelvault.dupe")).toBe("recorded-name");
	});
});

describe("plugin loader loaded directory", () => {
	const DUPE_MANIFEST = {
		id: "org.reelvault.dupe",
		name: "dupe",
		version: "1.0.0",
		entry: "./index.mjs",
		capabilities: ["eventHandler"],
	} satisfies PluginManifest;

	async function writeDuplicatedPlugin(pluginsDirectory: string, name: string): Promise<void> {
		const directory = join(pluginsDirectory, name);
		await mkdir(directory, { recursive: true });
		await write(join(directory, "plugin.json"), JSON.stringify({ ...DUPE_MANIFEST, name }));
		await write(join(directory, "index.mjs"), "export default { setup() {} };\n");
	}

	async function writeDuplicatedLockfile(pluginsDirectory: string, directory: string): Promise<void> {
		await write(
			join(pluginsDirectory, "plugins.lock.json"),
			JSON.stringify({
				version: 1,
				plugins: {
					"org.reelvault.dupe": {
						directory,
						integrity: "sha256-x",
						installedAt: "2026-09-20T00:00:00.000Z",
						source: "test",
						version: "1.0.0",
					},
				},
			}),
		);
	}

	async function createDuplicatedLoader(enabled: boolean): Promise<{ loader: PluginLoader; pluginsDirectory: string }> {
		const pluginsDirectory = await mkdtemp(join(tmpdir(), "reelvault-plugins-"));
		temporaryDirectories.push(pluginsDirectory);
		await writeDuplicatedPlugin(pluginsDirectory, "loaded-name");
		await writeDuplicatedPlugin(pluginsDirectory, "recorded-name");
		await writeDuplicatedLockfile(pluginsDirectory, "loaded-name");

		const registry = new PluginRegistry();
		if (enabled) {
			registry.begin(DUPE_MANIFEST);
			registry.enable("org.reelvault.dupe");
		}
		const config: Pick<PluginConfig, "load"> = { load: async () => ({}) };
		const loader = new PluginLoader(config as PluginConfig, registry, pluginsDirectory);

		return { loader, pluginsDirectory };
	}

	test("keeps answering the loaded directory after a hand-edited lockfile while loads keep preferring the lockfile", async () => {
		const { loader, pluginsDirectory } = await createDuplicatedLoader(true);
		expect(await loader.findDirectoryNameForPluginId("org.reelvault.dupe")).toBe("loaded-name");

		await writeDuplicatedLockfile(pluginsDirectory, "recorded-name");

		expect(await loader.getLoadedDirectoryName("org.reelvault.dupe")).toBe("loaded-name");
		expect(await loader.findDirectoryNameForPluginId("org.reelvault.dupe")).toBe("recorded-name");
	});

	test("falls back to the lockfile lookup when the loaded directory is renamed away", async () => {
		const { loader, pluginsDirectory } = await createDuplicatedLoader(true);
		expect(await loader.findDirectoryNameForPluginId("org.reelvault.dupe")).toBe("loaded-name");

		await rm(join(pluginsDirectory, "recorded-name"), { recursive: true, force: true });
		await rename(join(pluginsDirectory, "loaded-name"), join(pluginsDirectory, "moved-name"));

		expect(await loader.getLoadedDirectoryName("org.reelvault.dupe")).toBeUndefined();
		expect(await loader.findDirectoryNameForPluginId("org.reelvault.dupe")).toBe("moved-name");
	});

	test("falls back to the lockfile lookup when the loaded directory is deleted", async () => {
		const { loader, pluginsDirectory } = await createDuplicatedLoader(true);
		expect(await loader.findDirectoryNameForPluginId("org.reelvault.dupe")).toBe("loaded-name");

		await rm(join(pluginsDirectory, "loaded-name"), { recursive: true, force: true });
		await rm(join(pluginsDirectory, "recorded-name"), { recursive: true, force: true });

		expect(await loader.getLoadedDirectoryName("org.reelvault.dupe")).toBeUndefined();
		expect(await loader.findDirectoryNameForPluginId("org.reelvault.dupe")).toBeUndefined();
	});

	test("does not answer from the index for a plugin that is not enabled", async () => {
		const { loader } = await createDuplicatedLoader(false);
		expect(await loader.findDirectoryNameForPluginId("org.reelvault.dupe")).toBe("loaded-name");

		expect(await loader.getLoadedDirectoryName("org.reelvault.dupe")).toBeUndefined();
	});
});
