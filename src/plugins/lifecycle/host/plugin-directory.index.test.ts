import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTree } from "@/utils/filesystem/directory.utils";

import { isPluginDirectoryName, PluginDirectoryIndex } from "./plugin-directory.indexer";

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map(async (directory) => await removeTree(directory)));
});

async function writePlugin(pluginsDirectory: string, directoryName: string, id: string): Promise<void> {
	const pluginDirectory = join(pluginsDirectory, directoryName);
	await mkdir(pluginDirectory, { recursive: true });
	await writeFile(
		join(pluginDirectory, "plugin.json"),
		JSON.stringify({ id, name: id, version: "1.0.0", entry: "./index.mjs", capabilities: ["eventHandler"] }),
	);
	await writeFile(join(pluginDirectory, "index.mjs"), "export default { setup() {} };\n");
}

async function createPluginsRoot(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "reelvault-plugin-index-"));
	temporaryDirectories.push(root);

	return root;
}

describe("PluginDirectoryIndex", () => {
	test("distinguishes plugin package directories from support and invalid directories", () => {
		expect(isPluginDirectoryName("org.reelvault.x")).toBe(true);
		expect(isPluginDirectoryName("node_modules")).toBe(false);
		expect(isPluginDirectoryName(".runtime")).toBe(false);
		expect(isPluginDirectoryName("not a plugin")).toBe(false);
		expect(isPluginDirectoryName("$bad")).toBe(false);
	});

	test("set, get, and delete round-trip entries", () => {
		const index = new PluginDirectoryIndex();
		expect(index.get("org.reelvault.x")).toBeUndefined();

		index.set("org.reelvault.x", "org.reelvault.x");
		expect(index.get("org.reelvault.x")).toBe("org.reelvault.x");

		index.delete("org.reelvault.x");
		expect(index.get("org.reelvault.x")).toBeUndefined();
	});

	test("refresh indexes plugin manifests and skips support and stray directories", async () => {
		const pluginsDirectory = await createPluginsRoot();
		await writePlugin(pluginsDirectory, "pkg-a", "org.reelvault.a");
		await writePlugin(pluginsDirectory, "pkg-b", "org.reelvault.b");
		await writePlugin(pluginsDirectory, "node_modules", "org.reelvault.shim");
		await writePlugin(pluginsDirectory, ".runtime", "org.reelvault.runtime");
		await mkdir(join(pluginsDirectory, "stray"), { recursive: true });

		const index = new PluginDirectoryIndex();
		await index.refresh(pluginsDirectory);

		expect(index.get("org.reelvault.a")).toBe("pkg-a");
		expect(index.get("org.reelvault.b")).toBe("pkg-b");
		expect(index.get("org.reelvault.shim")).toBeUndefined();
		expect(index.get("org.reelvault.runtime")).toBeUndefined();
	});

	test("refresh does not re-read the manifest of a directory it already indexed", async () => {
		const pluginsDirectory = await createPluginsRoot();
		await writePlugin(pluginsDirectory, "pkg-a", "org.reelvault.a");
		const index = new PluginDirectoryIndex();
		await index.refresh(pluginsDirectory);
		await writePlugin(pluginsDirectory, "pkg-a", "org.reelvault.changed");

		await index.refresh(pluginsDirectory);

		expect(index.get("org.reelvault.a")).toBe("pkg-a");
		expect(index.get("org.reelvault.changed")).toBeUndefined();
	});

	test("resolve returns a live indexed entry without rescanning the plugins root", async () => {
		const pluginsDirectory = await createPluginsRoot();
		await writePlugin(pluginsDirectory, "pkg-a", "org.reelvault.a");
		await writePlugin(pluginsDirectory, "pkg-b", "org.reelvault.b");
		const index = new PluginDirectoryIndex();
		index.set("org.reelvault.a", "pkg-a");

		await expect(index.resolve("org.reelvault.a", pluginsDirectory)).resolves.toBe("pkg-a");
		expect(index.get("org.reelvault.b")).toBeUndefined();
	});

	test("resolve drops a stale entry and finds nothing when the package is gone", async () => {
		const pluginsDirectory = await createPluginsRoot();
		const index = new PluginDirectoryIndex();
		index.set("org.reelvault.gone", "org.reelvault.gone");

		await expect(index.resolve("org.reelvault.gone", pluginsDirectory)).resolves.toBeUndefined();
		expect(index.get("org.reelvault.gone")).toBeUndefined();
	});

	test("resolve rebuilds the index from manifests when the id is unknown", async () => {
		const pluginsDirectory = await createPluginsRoot();
		await writePlugin(pluginsDirectory, "renamed-dir", "org.reelvault.renamed");
		const index = new PluginDirectoryIndex();

		await expect(index.resolve("org.reelvault.renamed", pluginsDirectory)).resolves.toBe("renamed-dir");
	});
});

describe("PluginDirectoryIndex refresh manifests", () => {
	test("refresh returns the manifests it read keyed by directory name, with unreadable ones undefined", async () => {
		const pluginsDirectory = await createPluginsRoot();
		await writePlugin(pluginsDirectory, "pkg-a", "org.reelvault.a");
		await writePlugin(pluginsDirectory, "pkg-b", "org.reelvault.b");
		await mkdir(join(pluginsDirectory, "pkg-broken"), { recursive: true });
		await writeFile(join(pluginsDirectory, "pkg-broken", "plugin.json"), JSON.stringify({ name: "NoId", version: "1.0.0" }));
		await mkdir(join(pluginsDirectory, "stray"), { recursive: true });

		const index = new PluginDirectoryIndex();
		const result = await index.refresh(pluginsDirectory);

		expect(result.directories.toSorted()).toEqual(["pkg-a", "pkg-b", "pkg-broken", "stray"]);
		expect(result.manifests.get("pkg-a")?.id).toBe("org.reelvault.a");
		expect(result.manifests.get("pkg-a")?.version).toBe("1.0.0");
		expect(result.manifests.get("pkg-b")?.id).toBe("org.reelvault.b");
		expect(result.manifests.has("pkg-broken")).toBe(true);
		expect(result.manifests.get("pkg-broken")).toBeUndefined();
		expect(result.manifests.has("stray")).toBe(true);
		expect(result.manifests.get("stray")).toBeUndefined();
	});

	test("refresh picks the alphabetically first directory when two carry the same plugin id", async () => {
		const pluginsDirectory = await createPluginsRoot();
		await writePlugin(pluginsDirectory, "pkg-z", "org.reelvault.duplicate");
		await writePlugin(pluginsDirectory, "pkg-a", "org.reelvault.duplicate");

		const index = new PluginDirectoryIndex();
		const result = await index.refresh(pluginsDirectory);

		expect(index.get("org.reelvault.duplicate")).toBe("pkg-a");
		expect(result.manifests.get("pkg-z")?.id).toBe("org.reelvault.duplicate");
	});

	test("refresh skips directories whose names cannot be a plugin id", async () => {
		const pluginsDirectory = await createPluginsRoot();
		await writePlugin(pluginsDirectory, "not a plugin", "org.reelvault.bad");

		const index = new PluginDirectoryIndex();
		const result = await index.refresh(pluginsDirectory);

		expect(result.directories).toEqual([]);
		expect(index.get("org.reelvault.bad")).toBeUndefined();
	});

	test("refresh omits already-indexed directories from the manifests it returns", async () => {
		const pluginsDirectory = await createPluginsRoot();
		await writePlugin(pluginsDirectory, "pkg-a", "org.reelvault.a");
		const index = new PluginDirectoryIndex();
		await index.refresh(pluginsDirectory);
		await writePlugin(pluginsDirectory, "pkg-a", "org.reelvault.changed");

		const result = await index.refresh(pluginsDirectory);

		expect(result.directories).toEqual(["pkg-a"]);
		expect(result.manifests.has("pkg-a")).toBe(false);
		expect(index.get("org.reelvault.a")).toBe("pkg-a");
		expect(index.get("org.reelvault.changed")).toBeUndefined();
	});
});
