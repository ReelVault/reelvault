import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { PluginManifest } from "@reelvault/sdk/plugin";

import { removeTree } from "@/utils/filesystem/directory.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import { PluginLoadBatches } from "./plugin-loader.batches";
import type { PluginRegistry } from "./plugin.registry";

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map(async (directory) => await removeTree(directory)));
});

async function createPluginsRoot(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "reelvault-plugin-batches-"));
	temporaryDirectories.push(root);

	return root;
}

async function writePlugin(pluginsDirectory: string, directoryName: string, manifest: unknown): Promise<void> {
	const pluginDirectory = join(pluginsDirectory, directoryName);
	await mkdir(pluginDirectory, { recursive: true });
	await writeFile(join(pluginDirectory, "plugin.json"), JSON.stringify(manifest));
}

function batchesFor(pluginsDirectory: string): PluginLoadBatches {
	return new PluginLoadBatches({
		pluginsDirectory,
		registry: {} as unknown as PluginRegistry,
		logger: createLogger("PluginLoadBatchesTest"),
		load: async () => undefined,
	});
}

const PRELOADED_MANIFEST = {
	id: "org.example.preloaded",
	name: "Preloaded fixture",
	version: "9.9.9",
	entry: "./index.mjs",
	capabilities: ["eventHandler"],
} satisfies PluginManifest;

describe("plugin loader manifest reads", () => {
	test("reuses a manifest the directory index already read instead of reading it again", async () => {
		const pluginsDirectory = await createPluginsRoot();
		// The disk copy differs from the preloaded one; only reuse yields 9.9.9.
		await writePlugin(pluginsDirectory, "pkg-a", {
			id: "org.example.disk",
			name: "Disk fixture",
			version: "1.0.0",
			entry: "./index.mjs",
			capabilities: ["eventHandler"],
		});

		const manifests = await batchesFor(pluginsDirectory).readManifests(["pkg-a"], new Map([["pkg-a", PRELOADED_MANIFEST]]));

		expect(manifests.get("pkg-a")?.id).toBe("org.example.preloaded");
		expect(manifests.get("pkg-a")?.version).toBe("9.9.9");
		expect([...manifests.keys()]).toEqual(["pkg-a"]);
	});

	test("reads from disk the manifests it was not given and reports unreadable ones as undefined", async () => {
		const pluginsDirectory = await createPluginsRoot();
		await writePlugin(pluginsDirectory, "pkg-b", {
			id: "org.example.b",
			name: "B fixture",
			version: "2.3.4",
			entry: "./index.mjs",
			capabilities: ["eventHandler"],
		});
		await writePlugin(pluginsDirectory, "pkg-broken", { name: "NoId", version: "1.0.0" });

		const manifests = await batchesFor(pluginsDirectory).readManifests(["pkg-b", "pkg-broken"]);

		expect(manifests.get("pkg-b")?.id).toBe("org.example.b");
		expect(manifests.get("pkg-b")?.version).toBe("2.3.4");
		expect(manifests.has("pkg-broken")).toBe(true);
		expect(manifests.get("pkg-broken")).toBeUndefined();
		expect([...manifests.keys()]).toEqual(["pkg-b", "pkg-broken"]);
	});
});
