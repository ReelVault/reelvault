import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { DomainError } from "@/utils/errors/domain.errors";
import { directoryExists, removeTree } from "@/utils/filesystem/directory.utils";

import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../tests/helpers/wait.helper";
import { pluginRuntimeRoot } from "./plugin-runtime.service";
import { PluginConfig } from "./plugin.config";
import { PluginLoader } from "./plugin.loader";
import { PluginRegistry } from "./plugin.registry";

const PLUGIN_ID = "org.reelvault.worker-loader";
const PLUGIN_DIRECTORY = "worker-fixture";
const SDK_PLUGIN_INDEX = join(import.meta.dir, "../../../node_modules/@reelvault/sdk/dist/plugin/index.mjs");

useTestDatabase();

const temporaryDirectories: string[] = [];
const loaders: PluginLoader[] = [];

afterEach(async () => {
	for (const loader of loaders.splice(0)) await loader.unloadAll();
	for (const directory of temporaryDirectories.splice(0).toReversed()) await removeTree(directory);
});

const FIXTURE = `export default {
	async setup(host) {
		host.events.on("plugin.enabled", async () => undefined);
	},
};
`;

const CONFIGURED_FIXTURE = `import { defineConfig, definePlugin, field } from "${SDK_PLUGIN_INDEX}";

export default definePlugin(
	defineConfig({
		greeting: field.string({ label: "Greeting", minLength: 3, default: "hello" }),
	}),
	{
		async setup(host) {
			host.logger.info("configured", { greeting: host.config.greeting });
		},
	},
);
`;

/** Hooks that never settle: a load or unload step can only be released by its deadline. */
const HANGING_HOOKS = `
	async onEnable() {
		await new Promise(() => undefined);
	},
	async onUnload() {
		await new Promise(() => undefined);
	},`;

/**
 * A worker fixture that appends one token line per tick while its isolate runs.
 * The token is minted at module evaluation, so a reload's new Worker writes a
 * new token while a terminated one stops writing its own: the file is the
 * termination probe, not a log.
 */
function heartbeatSource(beatPath: string, extra: { setupBody?: string; hooks?: string } = {}): string {
	const setupBody = extra.setupBody ?? 'host.events.on("plugin.enabled", () => undefined);';
	const hooks = extra.hooks ?? "";

	return `import { appendFileSync } from "node:fs";

const token = Math.random().toString(36).slice(2);
setInterval(() => appendFileSync(${JSON.stringify(beatPath)}, token + "\\n"), 10);

export default {
	async setup(host) {
		${setupBody}
	},${hooks}
};
`;
}

/** The crash happens after the event handler returned, i.e. inside the worker's own event loop. */
const CRASHING_SETUP = `host.events.on("plugin.enabled", () => {
			setTimeout(() => {
				throw new Error("crash after the request");
			}, 0);
		});`;

/**
 * The timer throws while setup is still pending: the Worker dies mid-load, so
 * both the crash recovery and the load failure path own the same plugin.
 */
const CRASH_DURING_SETUP = `setTimeout(() => {
			throw new Error("crash during setup");
		}, 0);
		await new Promise((resolve) => setTimeout(resolve, 100));`;

async function beatLines(beatPath: string): Promise<string[]> {
	const content = await readFile(beatPath, "utf8").catch(() => "");

	return content.split("\n").filter((line) => line.length > 0);
}

async function createPluginsDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "reelvault-worker-loader-"));
	temporaryDirectories.push(directory);

	return directory;
}

async function createFixture(
	pluginsDirectory: string,
	options: { id?: string; directory?: string; capabilities?: string[]; source?: string } = {},
): Promise<void> {
	const id = options.id ?? PLUGIN_ID;
	const pluginDirectory = join(pluginsDirectory, options.directory ?? PLUGIN_DIRECTORY);
	await mkdir(pluginDirectory, { recursive: true });
	await writeFile(
		join(pluginDirectory, "plugin.json"),
		JSON.stringify({
			id,
			name: "Worker fixture",
			version: "1.0.0",
			entry: "./index.mjs",
			capabilities: options.capabilities ?? ["eventHandler"],
		}),
	);
	await writeFile(join(pluginDirectory, "index.mjs"), options.source ?? FIXTURE);
}

function createLoader(pluginsDirectory: string, workerIsolation: boolean): { loader: PluginLoader; registry: PluginRegistry } {
	const registry = new PluginRegistry();
	const config = new PluginConfig(pluginsDirectory);
	const isolation = workerIsolation ? () => "worker" as const : undefined;
	const loader = isolation
		? new PluginLoader(config, registry, pluginsDirectory, undefined, undefined, isolation)
		: new PluginLoader(config, registry, pluginsDirectory);
	loaders.push(loader);

	return { loader, registry };
}

describe("plugin loader isolation switch", () => {
	test("worker-selected plugin loads over the bridge with no runtime mirror", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		await createFixture(pluginsDirectory);
		const { loader, registry } = createLoader(pluginsDirectory, true);

		await loader.load(PLUGIN_DIRECTORY);

		expect(registry.get(PLUGIN_ID)?.state).toBe("enabled");
		expect(loader.getRuntimeDirectory(PLUGIN_ID)).toBeUndefined();
		// The fresh isolate replaces the UUID mirror: nothing is materialized on disk.
		expect(await directoryExists(pluginRuntimeRoot(pluginsDirectory))).toBeFalse();
		expect(loader.getRuntimeContributions(PLUGIN_ID)?.events).toEqual(["plugin.enabled"]);
	});

	test("in-process stays the default: the plugin gets a runtime mirror", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		await createFixture(pluginsDirectory);
		const { loader, registry } = createLoader(pluginsDirectory, false);

		await loader.load(PLUGIN_DIRECTORY);

		expect(registry.get(PLUGIN_ID)?.state).toBe("enabled");
		expect(loader.getRuntimeDirectory(PLUGIN_ID)).toBeString();
		expect(await directoryExists(pluginRuntimeRoot(pluginsDirectory))).toBeTrue();
		expect(loader.getRuntimeContributions(PLUGIN_ID)?.events).toEqual(["plugin.enabled"]);
	});

	test("refuses worker isolation for a capability the bridge does not serve", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		await createFixture(pluginsDirectory, { capabilities: ["eventHandler", "jobs"] });
		const { loader } = createLoader(pluginsDirectory, true);

		await expect(loader.load(PLUGIN_DIRECTORY)).rejects.toMatchObject({
			category: "validation",
			code: "plugin.isolation_unsupported",
		});
	});

	test("the plugin's config definition reaches the main thread for the admin form and the save path", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		await createFixture(pluginsDirectory, { source: CONFIGURED_FIXTURE });
		const { loader, registry } = createLoader(pluginsDirectory, true);

		await loader.load(PLUGIN_DIRECTORY);

		const definition = registry.get(PLUGIN_ID)?.configDefinition;
		expect(definition?.descriptors).toEqual([{ name: "greeting", type: "string", label: "Greeting", default: "hello", minLength: 3 }]);
		expect(definition?.parse({})).toEqual({ greeting: "hello" });
	});

	test("a failed worker unloads its plugin instead of leaving it enabled", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		await createFixture(pluginsDirectory);
		const { loader, registry } = createLoader(pluginsDirectory, true);
		await loader.load(PLUGIN_DIRECTORY);

		loader.handleWorkerFailure(
			PLUGIN_ID,
			new DomainError("internal", "Worker crashed", { code: "plugin.lifecycle_failed", params: { pluginId: PLUGIN_ID } }),
		);

		// The recovery unload runs through the lifecycle runner; wait until it released the scope.
		await waitFor(() => registry.hasFailure(PLUGIN_ID) && loader.getRuntimeContributions(PLUGIN_ID) === undefined);
		expect(registry.get(PLUGIN_ID)).toBeUndefined();
	});

	test("the registry reports how a plugin ran and drops the mode with its record", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		await createFixture(pluginsDirectory);
		const { loader, registry } = createLoader(pluginsDirectory, true);

		await loader.load(PLUGIN_DIRECTORY);
		expect(registry.getRuntimeMode(PLUGIN_ID)).toBe("worker");

		await loader.unloadAll();
		expect(registry.getRuntimeMode(PLUGIN_ID)).toBeUndefined();
	});
});

describe("plugin worker lifecycle", () => {
	test("unloading a worker-hosted plugin terminates its Worker", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		const beatPath = join(pluginsDirectory, "beats.log");
		await createFixture(pluginsDirectory, { source: heartbeatSource(beatPath) });
		const { loader } = createLoader(pluginsDirectory, true);
		await loader.load(PLUGIN_DIRECTORY);
		await waitFor(async () => (await beatLines(beatPath)).length > 0);

		await loader.unloadAll();

		// Let a write already in flight land, then a terminated worker must add nothing.
		await Bun.sleep(50);
		const afterUnload = (await beatLines(beatPath)).length;
		await Bun.sleep(120);
		expect(await beatLines(beatPath)).toHaveLength(afterUnload);
	});

	test("reloading a worker-hosted plugin terminates the Worker it replaces", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		const beatPath = join(pluginsDirectory, "beats.log");
		await createFixture(pluginsDirectory, { source: heartbeatSource(beatPath) });
		const { loader, registry } = createLoader(pluginsDirectory, true);
		await loader.load(PLUGIN_DIRECTORY);
		await waitFor(async () => (await beatLines(beatPath)).length > 0);
		const [replacedToken] = await beatLines(beatPath);
		if (!replacedToken) throw new Error("The fixture wrote no heartbeat");

		await loader.reloadPlugin(PLUGIN_ID);

		expect(registry.get(PLUGIN_ID)?.state).toBe("enabled");
		await waitFor(async () => (await beatLines(beatPath)).some((token) => token !== replacedToken));
		const replacedCount = (await beatLines(beatPath)).filter((token) => token === replacedToken).length;
		await Bun.sleep(120);
		expect((await beatLines(beatPath)).filter((token) => token === replacedToken)).toHaveLength(replacedCount);
	});

	test("shutdown terminates every plugin Worker within the step budget", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		const beatPath = join(pluginsDirectory, "beats.log");
		await createFixture(pluginsDirectory, { source: heartbeatSource(beatPath) });
		await createFixture(pluginsDirectory, {
			id: "org.reelvault.worker-loader-second",
			directory: "worker-fixture-second",
			source: heartbeatSource(beatPath),
		});
		const { loader } = createLoader(pluginsDirectory, true);
		await loader.load(PLUGIN_DIRECTORY);
		await loader.load("worker-fixture-second");
		await waitFor(async () => new Set(await beatLines(beatPath)).size >= 2);

		const startedAt = performance.now();
		await loader.unloadAll();
		const elapsedMs = performance.now() - startedAt;
		console.log(`[lifecycle] unloadAll of two worker plugins took ${elapsedMs.toFixed(1)} ms`);

		// Both unload hooks are empty, so only the synchronous terminations remain to bound.
		expect(elapsedMs).toBeLessThan(1_000);
		await Bun.sleep(50);
		const afterShutdown = (await beatLines(beatPath)).length;
		await Bun.sleep(120);
		expect(await beatLines(beatPath)).toHaveLength(afterShutdown);
	});

	test("a load that misses its deadline is terminated before its hanging hooks can run", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		const beatPath = join(pluginsDirectory, "beats.log");
		await createFixture(pluginsDirectory, { source: heartbeatSource(beatPath, { hooks: HANGING_HOOKS }) });
		// The load deadline is the clock this test shortens; everything else stays real.
		// 500 ms keeps Worker startup comfortably inside the deadline, so the timeout lands on onEnable.
		const lifecycle = spyOn(serverConfig.plugins, "lifecycle", "get").mockReturnValue({
			...serverConfig.plugins.lifecycle,
			loadTimeoutMs: 500,
		});
		try {
			const { loader, registry } = createLoader(pluginsDirectory, true);

			await expect(loader.load(PLUGIN_DIRECTORY)).rejects.toMatchObject({ name: "PromiseTimeoutError" });
			expect(registry.hasFailure(PLUGIN_ID)).toBeTrue();

			// The hanging onUnload would keep the isolate (and its heartbeat) alive; the timeout
			// path kills the worker before cleanup can wait on it.
			await Bun.sleep(50);
			const afterTimeout = (await beatLines(beatPath)).length;
			await Bun.sleep(150);
			expect(await beatLines(beatPath)).toHaveLength(afterTimeout);
		} finally {
			lifecycle.mockRestore();
		}
	});

	test("a failed load terminates its Worker", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		const beatPath = join(pluginsDirectory, "beats.log");
		await createFixture(pluginsDirectory, { source: heartbeatSource(beatPath, { setupBody: 'throw new Error("setup failed");' }) });
		const { loader, registry } = createLoader(pluginsDirectory, true);

		await expect(loader.load(PLUGIN_DIRECTORY)).rejects.toBeInstanceOf(Error);

		expect(registry.hasFailure(PLUGIN_ID)).toBeTrue();
		expect(registry.getFailedStatuses()[0]?.errorCode).toBe("plugin.load_failed");
		// The worker is killed on the way out: its heartbeat must stop.
		await Bun.sleep(50);
		const afterFailure = (await beatLines(beatPath)).length;
		await Bun.sleep(120);
		expect(await beatLines(beatPath)).toHaveLength(afterFailure);
	});

	test("a Worker that dies mid-setup fails the load once, keeping the crash as the error", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		await createFixture(pluginsDirectory, {
			source: heartbeatSource(join(pluginsDirectory, "beats.log"), { setupBody: CRASH_DURING_SETUP }),
		});
		const { loader, registry } = createLoader(pluginsDirectory, true);

		await expect(loader.load(PLUGIN_DIRECTORY)).rejects.toMatchObject({ code: "plugin.lifecycle_failed" });

		expect(registry.get(PLUGIN_ID)).toBeUndefined();
		expect(registry.getFailedStatuses().filter((status) => status.id === PLUGIN_ID)).toHaveLength(1);
	});

	test("a Worker crash after a request surfaces once and disables its plugin", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		const beatPath = join(pluginsDirectory, "beats.log");
		await createFixture(pluginsDirectory, { source: heartbeatSource(beatPath, { setupBody: CRASHING_SETUP }) });
		const { loader, registry } = createLoader(pluginsDirectory, true);
		await loader.load(PLUGIN_DIRECTORY);

		await waitFor(() => registry.hasFailure(PLUGIN_ID));

		expect(registry.get(PLUGIN_ID)).toBeUndefined();
		const failed = registry.getFailedStatuses().filter((status) => status.id === PLUGIN_ID);
		expect(failed).toHaveLength(1);
		expect(failed[0]?.errorCode).toBe("plugin.lifecycle_failed");
		// The crash recovery terminated the worker: no heartbeat survives it.
		await Bun.sleep(50);
		const afterCrash = (await beatLines(beatPath)).length;
		await Bun.sleep(120);
		expect(await beatLines(beatPath)).toHaveLength(afterCrash);
	});
});
