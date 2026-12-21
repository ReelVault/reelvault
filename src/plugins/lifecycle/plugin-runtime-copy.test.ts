import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { existsSync, readdirSync, statSync } from "node:fs";
import { chmod, copyFile, link, mkdir, mkdtemp, readdir, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { removeTree } from "@/utils/filesystem/directory.utils";

import { clearPluginRuntimes, materializePluginRuntime, pluginRuntimeRoot, removePluginRuntime } from "./plugin-runtime.service";

const temporaryDirectories: string[] = [];
/** The runtime directory name is a random UUID (RFC 4122 version 4). */
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
	for (const [relativePath, content] of Object.entries(files)) {
		const target = join(root, relativePath);
		await mkdir(join(target, ".."), { recursive: true });
		await writeFile(target, content);
	}
}

describe("plugin runtime copy", () => {
	let pluginsDirectory: string;

	beforeEach(async () => {
		pluginsDirectory = await mkdtemp(join(tmpdir(), "reelvault-runtime-"));
		temporaryDirectories.push(pluginsDirectory);
	});

	afterEach(async () => {
		await Promise.all(temporaryDirectories.splice(0).map(async (directory) => await removeTree(directory)));
	});

	test("pluginRuntimeRoot nests the .runtime directory under the plugins root", () => {
		expect(pluginRuntimeRoot("/plugins")).toBe(join("/plugins", ".runtime"));
	});

	test("materializePluginRuntime mirrors the whole package into a unique directory", async () => {
		const pluginDir = join(pluginsDirectory, "pkg");
		await writeTree(pluginDir, {
			"index.mjs": "export default {};\n",
			"lib/dep.mjs": "export const dep = 1;\n",
		});

		const runtimeDir = await materializePluginRuntime(pluginDir, pluginRuntimeRoot(pluginsDirectory));

		// The mirror lives in a fresh `<plugins>/.runtime/<uuid>` directory.
		expect(dirname(runtimeDir)).toBe(join(pluginsDirectory, ".runtime"));
		expect(basename(runtimeDir)).toMatch(UUID_REGEX);
		await expect(Bun.file(join(runtimeDir, "index.mjs")).text()).resolves.toBe("export default {};\n");
		await expect(Bun.file(join(runtimeDir, "lib", "dep.mjs")).text()).resolves.toBe("export const dep = 1;\n");

		await materializePluginRuntime(pluginDir, pluginRuntimeRoot(pluginsDirectory));

		// A second materialization adds its own directory instead of reusing the first.
		expect(readdirSync(join(pluginsDirectory, ".runtime"))).toHaveLength(2);
	});

	test("materialization skips .git directories and mirrors regular files of symlinked trees", async () => {
		const pluginDir = join(pluginsDirectory, "pkg");
		const outsideDir = join(pluginsDirectory, "outside");
		await writeTree(pluginDir, { "index.mjs": "export default {};\n", ".git/HEAD": "ref: refs/heads/main\n" });
		await writeTree(outsideDir, { "shared.txt": "shared content\n" });
		await symlink(outsideDir, join(pluginDir, "vendor"));

		const runtimeDir = await materializePluginRuntime(pluginDir, pluginRuntimeRoot(pluginsDirectory));

		const gitHead = Bun.file(join(runtimeDir, ".git", "HEAD"));
		await expect(gitHead.exists()).resolves.toBeFalse();
		await expect(Bun.file(join(runtimeDir, "vendor", "shared.txt")).text()).resolves.toBe("shared content\n");
	});

	test("a symlink back to an ancestor terminates after one extra copy of the package", async () => {
		const pluginDir = join(pluginsDirectory, "pkg");
		await writeTree(pluginDir, { "index.mjs": "export default {};\n", "nested/inner.txt": "inner\n" });
		await symlink(pluginDir, join(pluginDir, "nested", "back"));

		const runtimeDir = await materializePluginRuntime(pluginDir, pluginRuntimeRoot(pluginsDirectory));

		// The ancestor is followed once through the link; its second visit through the same link is skipped.
		await expect(Bun.file(join(runtimeDir, "nested", "back", "nested", "inner.txt")).text()).resolves.toBe("inner\n");
		expect(existsSync(join(runtimeDir, "nested", "back", "nested", "back"))).toBeFalse();
	});

	test("clearPluginRuntimes wipes every materialized runtime", async () => {
		const pluginDir = join(pluginsDirectory, "pkg");
		await writeTree(pluginDir, { "index.mjs": "export default {};\n" });
		const first = await materializePluginRuntime(pluginDir, pluginRuntimeRoot(pluginsDirectory));
		const second = await materializePluginRuntime(pluginDir, pluginRuntimeRoot(pluginsDirectory));
		// Bun.file().exists() is false for directories, so the check uses the filesystem.
		expect([existsSync(first), existsSync(second)]).toEqual([true, true]);

		await clearPluginRuntimes(pluginRuntimeRoot(pluginsDirectory));

		expect([existsSync(first), existsSync(second)]).toEqual([false, false]);
		expect(existsSync(pluginRuntimeRoot(pluginsDirectory))).toBeFalse();
	});

	test("removePluginRuntime removes one runtime and tolerates a missing path", async () => {
		const pluginDir = join(pluginsDirectory, "pkg");
		await writeTree(pluginDir, { "index.mjs": "export default {};\n" });
		const runtimeDir = await materializePluginRuntime(pluginDir, pluginRuntimeRoot(pluginsDirectory));

		await removePluginRuntime(runtimeDir);
		await expect(Bun.file(join(runtimeDir, "index.mjs")).exists()).resolves.toBeFalse();
		await expect(removePluginRuntime(undefined)).resolves.toBeUndefined();
		await expect(removePluginRuntime(join(pluginsDirectory, "never-created"))).resolves.toBeUndefined();
	});
});

describe("plugin runtime copy safeguards", () => {
	let pluginsDirectory: string;

	beforeEach(async () => {
		pluginsDirectory = await mkdtemp(join(tmpdir(), "reelvault-runtime-"));
		temporaryDirectories.push(pluginsDirectory);
	});

	afterEach(async () => {
		await Promise.all(temporaryDirectories.splice(0).map(async (directory) => await removeTree(directory)));
	});

	test("omits the root config.json secret file while keeping nested package files", async () => {
		const pluginDir = join(pluginsDirectory, "pkg");
		await writeTree(pluginDir, {
			"index.mjs": "export default {};\n",
			"config.json": '{"apiKey":"top-secret"}\n',
			"assets/config.json": '{"public":true}\n',
		});
		await chmod(join(pluginDir, "config.json"), 0o600);

		const runtimeDir = await materializePluginRuntime(pluginDir, pluginRuntimeRoot(pluginsDirectory));

		expect(existsSync(join(runtimeDir, "config.json"))).toBeFalse();
		await expect(Bun.file(join(runtimeDir, "assets", "config.json")).text()).resolves.toBe('{"public":true}\n');
	});

	test("the copy fallback preserves owner-only source permissions", async () => {
		const pluginDir = join(pluginsDirectory, "pkg");
		await writeTree(pluginDir, { "index.mjs": "export default {};\n" });
		await chmod(join(pluginDir, "index.mjs"), 0o600);
		const realFs = { chmod, copyFile, link, mkdir, readdir, realpath, stat };
		await mock.module("node:fs/promises", () => ({
			...realFs,
			link: () => Promise.reject(new Error("EXDEV: cross-device link not permitted")),
		}));
		try {
			const runtimeDir = await materializePluginRuntime(pluginDir, pluginRuntimeRoot(pluginsDirectory));

			expect(statSync(join(runtimeDir, "index.mjs")).mode & 0o777).toBe(0o600);
		} finally {
			await mock.module("node:fs/promises", () => realFs);
		}
	});
});
