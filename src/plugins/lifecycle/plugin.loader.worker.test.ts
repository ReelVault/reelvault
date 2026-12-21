import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DomainError } from "@/utils/errors/domain.errors";
import { removeTree } from "@/utils/filesystem/directory.utils";

import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../tests/helpers/wait.helper";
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

async function createFixture(pluginsDirectory: string, capabilities: string[] = ["eventHandler"], source: string = FIXTURE): Promise<void> {
	const pluginDirectory = join(pluginsDirectory, PLUGIN_DIRECTORY);
	await mkdir(pluginDirectory, { recursive: true });
	await writeFile(
		join(pluginDirectory, "plugin.json"),
		JSON.stringify({ id: PLUGIN_ID, name: "Worker fixture", version: "1.0.0", entry: "./index.mjs", capabilities }),
	);
	await writeFile(join(pluginDirectory, "index.mjs"), source);
}

async function createLoader(
	workerIsolation: boolean,
	options: { capabilities?: string[]; source?: string } = {},
): Promise<{ loader: PluginLoader; registry: PluginRegistry }> {
	const pluginsDirectory = await mkdtemp(join(tmpdir(), "reelvault-worker-loader-"));
	temporaryDirectories.push(pluginsDirectory);
	await createFixture(pluginsDirectory, options.capabilities, options.source);
	const registry = new PluginRegistry();
	const config = new PluginConfig(pluginsDirectory);
	const isolation = workerIsolation
		? (manifest: { id: string }) => (manifest.id === PLUGIN_ID ? ("worker" as const) : ("in-process" as const))
		: undefined;
	const loader = isolation
		? new PluginLoader(config, registry, pluginsDirectory, undefined, undefined, isolation)
		: new PluginLoader(config, registry, pluginsDirectory);
	loaders.push(loader);

	return { loader, registry };
}

describe("plugin loader isolation switch", () => {
	test("worker-selected plugin loads over the bridge with no runtime mirror", async () => {
		const { loader, registry } = await createLoader(true);

		await loader.load(PLUGIN_DIRECTORY);

		expect(registry.get(PLUGIN_ID)?.state).toBe("enabled");
		expect(loader.getRuntimeDirectory(PLUGIN_ID)).toBeUndefined();
		expect(loader.getRuntimeContributions(PLUGIN_ID)?.events).toEqual(["plugin.enabled"]);
	});

	test("in-process stays the default: the plugin gets a runtime mirror", async () => {
		const { loader, registry } = await createLoader(false);

		await loader.load(PLUGIN_DIRECTORY);

		expect(registry.get(PLUGIN_ID)?.state).toBe("enabled");
		expect(loader.getRuntimeDirectory(PLUGIN_ID)).toBeString();
		expect(loader.getRuntimeContributions(PLUGIN_ID)?.events).toEqual(["plugin.enabled"]);
	});

	test("refuses worker isolation for a capability the bridge does not serve", async () => {
		const { loader } = await createLoader(true, { capabilities: ["eventHandler", "jobs"] });

		await expect(loader.load(PLUGIN_DIRECTORY)).rejects.toMatchObject({
			category: "validation",
			code: "plugin.isolation_unsupported",
		});
	});

	test("the plugin's config definition reaches the main thread for the admin form and the save path", async () => {
		const { loader, registry } = await createLoader(true, { source: CONFIGURED_FIXTURE });

		await loader.load(PLUGIN_DIRECTORY);

		const definition = registry.get(PLUGIN_ID)?.configDefinition;
		expect(definition?.descriptors).toEqual([{ name: "greeting", type: "string", label: "Greeting", default: "hello", minLength: 3 }]);
		expect(definition?.parse({})).toEqual({ greeting: "hello" });
	});

	test("a failed worker unloads its plugin instead of leaving it enabled", async () => {
		const { loader, registry } = await createLoader(true);
		await loader.load(PLUGIN_DIRECTORY);

		loader.handleWorkerFailure(
			PLUGIN_ID,
			new DomainError("internal", "Worker crashed", { code: "plugin.lifecycle_failed", params: { pluginId: PLUGIN_ID } }),
		);

		// The recovery unload runs through the lifecycle runner; wait until it released the scope.
		await waitFor(() => registry.hasFailure(PLUGIN_ID) && loader.getRuntimeContributions(PLUGIN_ID) === undefined);
		expect(registry.get(PLUGIN_ID)).toBeUndefined();
	});
});
