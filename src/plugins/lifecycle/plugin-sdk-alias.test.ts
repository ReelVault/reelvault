import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { env } from "@/config/env.config";
import { removeTree } from "@/utils/filesystem/directory.utils";

import { ensurePluginSdkShim } from "./plugin-sdk-alias.utils";

const shimPath = (pluginsDirectory: string): string => join(pluginsDirectory, "node_modules", "@reelvault", "sdk");

/** Content hash of every file under `directory`, keyed by its relative path. */
async function hashDirectory(directory: string): Promise<string> {
	const hash = createHash("sha256");
	for (const entry of (await readdir(directory, { recursive: true })).toSorted()) {
		const path = join(directory, entry);
		if (!(await stat(path)).isFile()) continue;
		hash.update(`${entry}\0`);
		hash.update(await readFile(path));
		hash.update("\0");
	}

	return hash.digest("hex");
}

/** File mtimes keyed by relative path, to prove a boot wrote nothing. */
async function mtimes(directory: string): Promise<Record<string, number>> {
	const result: Record<string, number> = {};
	for (const entry of (await readdir(directory, { recursive: true })).toSorted()) {
		const path = join(directory, entry);
		const stats = await stat(path);
		if (stats.isFile()) result[entry] = stats.mtimeMs;
	}

	return result;
}

async function setMtimes(directory: string, time: Date): Promise<void> {
	for (const entry of await readdir(directory, { recursive: true })) {
		const path = join(directory, entry);
		if ((await stat(path)).isFile()) await utimes(path, time, time);
	}
}

describe("plugin sdk shim", () => {
	test("lets an installed plugin resolve the SDK by package name", async () => {
		const pluginsDirectory = await mkdtemp(join(tmpdir(), `reelvault-plugin-shim-${process.pid}-`));
		try {
			const pluginDirectory = join(pluginsDirectory, "org.example.shim");
			await mkdir(pluginDirectory, { recursive: true });
			await writeFile(
				join(pluginDirectory, "entry.js"),
				'import { definePlugin, PluginHookRejection } from "@reelvault/sdk/plugin";\nexport const plugin = definePlugin({ setup() {} });\nexport const Rejection = PluginHookRejection;\n',
			);

			await ensurePluginSdkShim(pluginsDirectory);

			const mod = await import(join(pluginDirectory, "entry.js"));
			// The shim must re-export the host's own module, not a copy — otherwise
			// `instanceof PluginHookRejection` checks inside the host would fail.
			expect(mod.Rejection).toBe((await import("@reelvault/sdk/plugin")).PluginHookRejection);
		} finally {
			await removeTree(pluginsDirectory);
		}
	});

	test("exposes every SDK export subpath, including common/images", async () => {
		const pluginsDirectory = await mkdtemp(join(tmpdir(), `reelvault-plugin-shim-images-${process.pid}-`));
		try {
			const pluginDirectory = join(pluginsDirectory, "org.example.images");
			await mkdir(pluginDirectory, { recursive: true });
			await writeFile(join(pluginDirectory, "images.js"), 'export * from "@reelvault/sdk/common/images";\n');

			await ensurePluginSdkShim(pluginsDirectory);

			const plugin = await import(join(pluginDirectory, "images.js"));
			const host = await import("@reelvault/sdk/common/images");
			expect(plugin.IMAGE_SUPPORTED_WIDTHS).toBe(host.IMAGE_SUPPORTED_WIDTHS);

			const shimManifest = await Bun.file(join(pluginsDirectory, "node_modules", "@reelvault", "sdk", "package.json")).json();
			const sdkManifest = await Bun.file(join(import.meta.dir, "../../../node_modules/@reelvault/sdk/package.json")).json();
			expect(shimManifest.version).toBe(sdkManifest.version);
		} finally {
			await removeTree(pluginsDirectory);
		}
	});

	test("lets an installed plugin import the ui schema subpath by package name", async () => {
		const pluginsDirectory = await mkdtemp(join(tmpdir(), `reelvault-plugin-shim-schema-${process.pid}-`));
		try {
			const pluginDirectory = join(pluginsDirectory, "org.example.schema");
			await mkdir(pluginDirectory, { recursive: true });
			await writeFile(join(pluginDirectory, "schema.js"), 'export * from "@reelvault/sdk/ui/schema";\n');

			await ensurePluginSdkShim(pluginsDirectory);

			const plugin = await import(join(pluginDirectory, "schema.js"));
			const host = await import("@reelvault/sdk/ui/schema");
			expect(plugin.defineSchema).toBe(host.defineSchema);
			expect(Object.keys(plugin).toSorted()).toEqual(Object.keys(host).toSorted());
		} finally {
			await removeTree(pluginsDirectory);
		}
	});

	test("leaves an unchanged shim byte-identical and untouched on the next boot", async () => {
		const firstBoot = await mkdtemp(join(tmpdir(), `reelvault-plugin-shim-first-${process.pid}-`));
		const secondBoot = await mkdtemp(join(tmpdir(), `reelvault-plugin-shim-second-${process.pid}-`));
		try {
			await ensurePluginSdkShim(firstBoot);
			const goldenHash = await hashDirectory(shimPath(firstBoot));

			// A fresh process with the shim a previous boot already wrote.
			const shim = shimPath(secondBoot);
			await cp(shimPath(firstBoot), shim, { recursive: true });
			const previousBoot = new Date("2001-02-03T04:05:06Z");
			await setMtimes(shim, previousBoot);
			const before = await mtimes(shim);

			await ensurePluginSdkShim(secondBoot);

			expect(await hashDirectory(shim)).toBe(goldenHash);
			expect(await mtimes(shim)).toEqual(before);
		} finally {
			await Promise.all([removeTree(firstBoot), removeTree(secondBoot)]);
		}
	});

	test("repairs a shim left behind by an older SDK version", async () => {
		const firstBoot = await mkdtemp(join(tmpdir(), `reelvault-plugin-shim-current-${process.pid}-`));
		const staleBoot = await mkdtemp(join(tmpdir(), `reelvault-plugin-shim-stale-${process.pid}-`));
		try {
			await ensurePluginSdkShim(firstBoot);
			const goldenHash = await hashDirectory(shimPath(firstBoot));

			const shim = shimPath(staleBoot);
			await cp(shimPath(firstBoot), shim, { recursive: true });
			const manifestPath = join(shim, "package.json");
			const manifest = await Bun.file(manifestPath).json();
			manifest.version = "0.0.0-older";
			await writeFile(manifestPath, `${JSON.stringify(manifest, null, "\t")}\n`);
			const staleBootTime = new Date("2001-02-03T04:05:06Z");
			await utimes(manifestPath, staleBootTime, staleBootTime);

			await ensurePluginSdkShim(staleBoot);

			expect(await hashDirectory(shim)).toBe(goldenHash);
			const sdkManifest = await Bun.file(join(import.meta.dir, "../../../node_modules/@reelvault/sdk/package.json")).json();
			expect((await Bun.file(manifestPath).json()).version).toBe(sdkManifest.version);
			expect((await stat(manifestPath)).mtimeMs).toBeGreaterThan(staleBootTime.getTime());
		} finally {
			await Promise.all([removeTree(firstBoot), removeTree(staleBoot)]);
		}
	});
});

describe("plugin sdk shim install root", () => {
	test("finds the SDK under the server tree of a release layout", async () => {
		const installRoot = await mkdtemp(join(tmpdir(), `reelvault-plugin-shim-install-${process.pid}-`));
		const pluginsDirectory = join(installRoot, "plugins");
		const sdkRoot = join(installRoot, "server", "node_modules", "@reelvault", "sdk");
		const previousInstallRoot = env.REELVAULT_INSTALL_ROOT;
		try {
			await mkdir(join(sdkRoot, "dist"), { recursive: true });
			await writeFile(
				join(sdkRoot, "package.json"),
				JSON.stringify({
					name: "@reelvault/sdk",
					version: "8.7.6",
					type: "module",
					exports: { ".": "./dist/index.mjs", "./package.json": "./package.json" },
				}),
			);
			await writeFile(join(sdkRoot, "dist", "index.mjs"), "export const fromReleaseLayout = true;\n");
			// The release launcher exports the installation root; the SDK sits inside its server tree.
			env.REELVAULT_INSTALL_ROOT = installRoot;

			await ensurePluginSdkShim(pluginsDirectory);

			const shim = join(pluginsDirectory, "node_modules", "@reelvault", "sdk");
			expect((await Bun.file(join(shim, "package.json")).json()).version).toBe("8.7.6");
			expect(await Bun.file(join(shim, "index.mjs")).text()).toBe(`export * from ${JSON.stringify(join(sdkRoot, "dist", "index.mjs"))};\n`);
		} finally {
			env.REELVAULT_INSTALL_ROOT = previousInstallRoot;
			await removeTree(installRoot);
		}
	});
});
