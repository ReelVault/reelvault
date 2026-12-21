import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { write } from "bun";

import { encryptSecret } from "@/utils/crypto/secret-crypto.utils";
import { removeTree } from "@/utils/filesystem/directory.utils";

import { PluginConfig } from "./plugin.config";

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map(async (directory) => await removeTree(directory)));
});

describe("plugin configuration", () => {
	test("reports an unreadable config.json without treating it as saved values", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		const pluginDirectory = join(pluginsDirectory, "org.reelvault.broken");
		await mkdir(pluginDirectory, { recursive: true });
		await write(join(pluginDirectory, "config.json"), "{ not json");
		const config = new PluginConfig(pluginsDirectory);

		await expect(config.readError(pluginDirectory)).resolves.toBe("plugin.config_unreadable");
		await expect(config.load(pluginDirectory)).resolves.toEqual({});
	});

	test("reports no read error when config.json is absent or valid", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		await writeConfig(pluginsDirectory, "org.reelvault.valid", { titlePrefix: "Example" });
		const config = new PluginConfig(pluginsDirectory);

		await expect(config.readError(join(pluginsDirectory, "org.reelvault.valid"))).resolves.toBeUndefined();
		await expect(config.readError(join(pluginsDirectory, "org.reelvault.absent"))).resolves.toBeUndefined();
	});

	test("save merges an update into the stored config and keeps the keys it does not name", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		await writeConfig(pluginsDirectory, "org.reelvault.config", {
			titlePrefix: "Example",
			apiKey: "my-super-secret-api-key",
			nested: { accessToken: "access-token-value" },
		});
		const config = new PluginConfig(pluginsDirectory);

		await expect(config.load(join(pluginsDirectory, "org.reelvault.config"))).resolves.toEqual({
			titlePrefix: "Example",
			apiKey: "my-super-secret-api-key",
			nested: { accessToken: "access-token-value" },
		});

		await config.save("org.reelvault.config", {
			titlePrefix: "Updated Example",
			apiKey: "new-secret-key",
		});

		await expect(config.load(join(pluginsDirectory, "org.reelvault.config"))).resolves.toEqual({
			titlePrefix: "Updated Example",
			apiKey: "new-secret-key",
			nested: { accessToken: "access-token-value" },
		});
	});

	test("removes the listed keys before merging, so a reset leaves the other values in place", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		await writeConfig(pluginsDirectory, "org.reelvault.reset", { titlePrefix: "Example", apiKey: "secret" });
		const config = new PluginConfig(pluginsDirectory);

		const saved = await config.save("org.reelvault.reset", { titlePrefix: "Updated" }, undefined, ["apiKey"]);

		expect(saved).toEqual({ titlePrefix: "Updated" });
		expect(await config.load(join(pluginsDirectory, "org.reelvault.reset"))).toEqual({ titlePrefix: "Updated" });
	});

	test("rejects unsafe directory names", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		const config = new PluginConfig(pluginsDirectory);

		expect(() => config.resolvePluginDirectory("../outside")).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.config_directory_invalid" }),
		);
	});

	test("writes the config file with owner-only permissions", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		const pluginName = "org.reelvault.secure";
		await mkdir(join(pluginsDirectory, pluginName), { recursive: true });
		const config = new PluginConfig(pluginsDirectory);

		await config.save(pluginName, { apiKey: "secret" });

		const metadata = await stat(join(pluginsDirectory, pluginName, "config.json"));
		expect(metadata.mode & 0o777).toBe(0o600);
	});
});

describe("plugin configuration secrets", () => {
	test("seals a declared secret field at rest and opens it for the plugin", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		const pluginName = "org.reelvault.sealed";
		await mkdir(join(pluginsDirectory, pluginName), { recursive: true });
		const config = new PluginConfig(pluginsDirectory);

		await config.save(pluginName, { apiKey: "my-super-secret-api-key", titlePrefix: "Example" }, undefined, [], new Set(["apiKey"]));

		const stored = JSON.parse(await readFile(join(pluginsDirectory, pluginName, "config.json"), "utf8")) as Record<string, unknown>;
		expect(stored.titlePrefix).toBe("Example");
		expect(JSON.stringify(stored)).not.toContain("my-super-secret-api-key");
		await expect(config.load(join(pluginsDirectory, pluginName))).resolves.toEqual({
			apiKey: "my-super-secret-api-key",
			titlePrefix: "Example",
		});
	});

	test("opens a plaintext secret from an earlier version and seals it on the next save", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		const pluginName = "org.reelvault.legacy-secret";
		await writeConfig(pluginsDirectory, pluginName, { apiKey: "legacy-secret-value" });
		const config = new PluginConfig(pluginsDirectory);

		await expect(config.load(join(pluginsDirectory, pluginName))).resolves.toEqual({ apiKey: "legacy-secret-value" });

		await config.save(pluginName, {}, undefined, [], new Set(["apiKey"]));

		const stored = await readFile(join(pluginsDirectory, pluginName, "config.json"), "utf8");
		expect(stored).not.toContain("legacy-secret-value");
		await expect(config.load(join(pluginsDirectory, pluginName))).resolves.toEqual({ apiKey: "legacy-secret-value" });
	});

	test("reports a sealed value that cannot be opened instead of handing it to the plugin as text", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		const pluginName = "org.reelvault.broken-secret";
		await writeConfig(pluginsDirectory, pluginName, { apiKey: { $encrypted: "not-a-payload" } });
		const config = new PluginConfig(pluginsDirectory);

		await expect(config.readError(join(pluginsDirectory, pluginName))).resolves.toBe("plugin.config_unreadable");
		await expect(config.load(join(pluginsDirectory, pluginName))).resolves.toEqual({});
	});

	test("keeps a sealed value sealed when no field descriptor names it any more", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		const pluginName = "org.reelvault.unloaded-definition";
		const pluginDirectory = join(pluginsDirectory, pluginName);
		await mkdir(pluginDirectory, { recursive: true });
		await write(
			join(pluginDirectory, "config.json"),
			JSON.stringify({ authHeader: { $encrypted: encryptSecret("Bearer stored-token", "test-master") }, titlePrefix: "Example" }),
		);
		const config = new PluginConfig(pluginsDirectory, "test-master");

		await config.save(pluginName, { titlePrefix: "Updated" });

		const stored = await readFile(join(pluginDirectory, "config.json"), "utf8");
		expect(stored).not.toContain("Bearer stored-token");
		await expect(config.load(pluginDirectory)).resolves.toEqual({ authHeader: "Bearer stored-token", titlePrefix: "Updated" });
	});

	test("refuses a sealed value copied from another plugin's config instead of handing it over", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		const source = "org.reelvault.source";
		const target = "org.reelvault.target";
		await mkdir(join(pluginsDirectory, target), { recursive: true });
		const config = new PluginConfig(pluginsDirectory);
		await config.save(source, { apiKey: "copied-secret" }, undefined, [], new Set(["apiKey"]));
		const stored = JSON.parse(await readFile(join(pluginsDirectory, source, "config.json"), "utf8")) as { apiKey: unknown };
		await write(join(pluginsDirectory, target, "config.json"), JSON.stringify({ apiKey: stored.apiKey }));

		await expect(config.load(join(pluginsDirectory, target))).resolves.toEqual({});
		await expect(config.readError(join(pluginsDirectory, target))).resolves.toBe("plugin.config_unreadable");
	});

	test("refuses to overwrite a config it cannot open instead of dropping the sealed values", async () => {
		const pluginsDirectory = await createPluginsDirectory();
		const pluginName = "org.reelvault.unreadable-save";
		const pluginDirectory = join(pluginsDirectory, pluginName);
		await mkdir(pluginDirectory, { recursive: true });
		const original = JSON.stringify({ apiKey: { $encrypted: "not-a-payload" } });
		await write(join(pluginDirectory, "config.json"), original);
		const config = new PluginConfig(pluginsDirectory, "test-master");

		await expect(config.save(pluginName, { theme: "light" })).rejects.toMatchObject({ code: "plugin.config_unreadable" });
		expect(await readFile(join(pluginDirectory, "config.json"), "utf8")).toBe(original);
	});
});

async function createPluginsDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "reelvault-plugin-config-"));
	temporaryDirectories.push(directory);

	return directory;
}

async function writeConfig(pluginsDirectory: string, pluginName: string, config: Record<string, unknown>): Promise<void> {
	const pluginDirectory = join(pluginsDirectory, pluginName);
	await mkdir(pluginDirectory, { recursive: true });
	await write(join(pluginDirectory, "config.json"), JSON.stringify(config));
}
