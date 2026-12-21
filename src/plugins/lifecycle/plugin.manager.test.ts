import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { KeyedMutex } from "@/utils/async/concurrency.utils";
import { PromiseTimeoutError } from "@/utils/async/promise.utils";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { PluginLockfileStore } from "./installer/lockfile.store";
import { PluginManager } from "./manager/plugin-manager.service";
import { type PluginManagerState, runLifecycle } from "./manager/state.utils";
import { PluginConfig } from "./plugin.config";
import { PluginInstaller } from "./plugin.installer";
import { PluginLoader } from "./plugin.loader";
import { pluginRegistry } from "./plugin.registry";

/**
 * Plugins here are real packages: a manifest and an entry module loaded from disk.
 * The entry records what happens to it in a global log, and a test makes a plugin
 * fail by listing its `id@version` in the failure sets. Nothing inside the manager is stubbed.
 */
const DOMAIN_ERRORS_MODULE = join(import.meta.dir, "../../utils/errors/domain.errors.ts");
const CONTROL_KEY = "__reelvaultPluginManagerTest";

interface PluginControl {
	events: string[];
	failSetup: Set<string>;
	failUnload: Set<string>;
}

/** Config definitions as the loader reads them from a plugin's default export. */
const REQUIRED_API_KEY_CONFIG = `config: {
		fields: {},
		descriptors: [{ name: "apiKey", type: "secret", label: "API key", required: true }],
		parse(value) {
			return { apiKey: value.apiKey ?? "" };
		},
	},`;

const API_KEY_AND_THEME_CONFIG = `config: {
		fields: {},
		descriptors: [
			{ name: "apiKey", type: "secret", label: "API key", required: true },
			{ name: "theme", type: "string", label: "Theme" },
		],
		parse(value) {
			return { apiKey: value.apiKey ?? "", theme: value.theme ?? "dark" };
		},
	},`;

const LOCALE_CONFIG = `config: {
		fields: {},
		descriptors: [{ name: "language", type: "string", label: "Language" }],
		parse(value) {
			if (!/^[a-z]{2}-[A-Z]{2}$/.test(String(value.language ?? ""))) {
				throw new Error("Plugin configuration 'language' does not match the expected format");
			}
			return value;
		},
	},`;

const WRAPPED_LOCALE_CONFIG = `config: {
		fields: {},
		descriptors: [{ name: "language", type: "string", label: "Language" }],
		parse(value) {
			try {
				if (!/^[a-z]{2}-[A-Z]{2}$/.test(String(value.language ?? ""))) {
					throw new Error("Plugin configuration 'language' does not match the expected format");
				}
				return value;
			} catch (error) {
				throw new Error("Could not validate the submitted settings", { cause: error });
			}
		},
	},`;

const EMPTY_CONFIG = `config: {
		fields: {},
		descriptors: [],
		parse(value) {
			return value;
		},
	},`;

function resetControl(): void {
	(globalThis as Record<string, unknown>)[CONTROL_KEY] = {
		events: [],
		failSetup: new Set(),
		failUnload: new Set(),
	} satisfies PluginControl;
}

function readControl(): PluginControl {
	return (globalThis as Record<string, unknown>)[CONTROL_KEY] as PluginControl;
}

useTestDatabase();

let sourcesRoot = "";

beforeEach(async () => {
	resetControl();
	await removeTree(serverConfig.paths.plugins);
	await mkdir(serverConfig.paths.plugins, { recursive: true });
	sourcesRoot = await mkdtemp(join(tmpdir(), "reelvault-manager-sources-"));
});

afterEach(async () => {
	pluginRegistry.clear();
	await removeTree(sourcesRoot);
	await removeTree(serverConfig.paths.plugins);
	(globalThis as Record<string, unknown>)[CONTROL_KEY] = undefined;
});

interface PackageOptions {
	name?: string;
	/** Extra members of the default export, such as a `config` definition. */
	exportMembers?: string;
	/** Extra manifest fields, such as an isolation opt-in. */
	manifest?: Record<string, unknown>;
	/** Full replacement of the entry module source. */
	source?: string;
}

/** A plugin source directory with a manifest and an entry module. The directory is outside the plugins root. */
async function writePackage(id: string, version: string, options: PackageOptions = {}): Promise<string> {
	const directory = join(sourcesRoot, `${id}-${version}-${crypto.randomUUID()}`);
	await mkdir(directory, { recursive: true });
	await writeFile(
		join(directory, "plugin.json"),
		JSON.stringify({
			id,
			name: options.name ?? `Manager ${id}`,
			version,
			entry: "./index.mjs",
			capabilities: ["eventHandler"],
			...options.manifest,
		}),
	);
	await writeFile(join(directory, "index.mjs"), options.source ?? entrySource(id, version, options.exportMembers ?? ""));

	return directory;
}

function entrySource(id: string, version: string, exportMembers: string): string {
	const key = JSON.stringify(`${id}@${version}`);
	const name = JSON.stringify(id);
	const control = JSON.stringify(CONTROL_KEY);

	return `import { DomainError } from ${JSON.stringify(DOMAIN_ERRORS_MODULE)};
const control = () => globalThis[${control}];
export default {
	${exportMembers}
	setup() {
		control().events.push("setup:" + ${name});
		if (control().failSetup.has(${key})) throw new DomainError("internal", "setup failed", { code: "plugin.load_failed" });
	},
	onUnload() {
		control().events.push("unload:" + ${name});
		if (control().failUnload.has(${key})) throw new DomainError("internal", "onUnload failed", { code: "plugin.lifecycle_failed" });
	},
};
`;
}

/** The plugin's directory under the plugins root, as the installer named it. */
async function installedDirectory(manager: PluginManager, pluginId: string): Promise<string> {
	const directoryName = await manager.getPluginDirectoryName(pluginId);
	if (!directoryName) throw new Error(`No installed directory for ${pluginId}`);

	return join(serverConfig.paths.plugins, directoryName);
}

async function storedConfig(manager: PluginManager, pluginId: string): Promise<Record<string, unknown>> {
	return JSON.parse(await readFile(join(await installedDirectory(manager, pluginId), "config.json"), "utf8"));
}

/** A fresh manager instance, as after a server restart: the in-memory registry is empty. */
function restartedManager(): PluginManager {
	pluginRegistry.clear();

	return new PluginManager();
}

describe("PluginManager enable and disable", () => {
	test("disabling a plugin unloads it, and the disabled state survives a restart", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.toggle", "1.0.0"), { source: "test" });
		readControl().events.length = 0;

		await manager.setEnabled("org.reelvault.toggle", false);
		expect(readControl().events).toEqual(["unload:org.reelvault.toggle"]);
		expect(await manager.getStatus()).toEqual([expect.objectContaining({ id: "org.reelvault.toggle", state: "disabled" })]);

		readControl().events.length = 0;
		const afterRestart = restartedManager();
		await afterRestart.loadPlugins();

		expect(readControl().events).toEqual([]);
		expect(await afterRestart.getStatus()).toEqual([expect.objectContaining({ id: "org.reelvault.toggle", state: "disabled" })]);
	});

	test("status follows the lockfile disabled flag when it is edited outside the manager", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.outside", "1.0.0"), { source: "test" });
		await manager.setEnabled("org.reelvault.outside", false);
		expect(await manager.getStatus()).toEqual([expect.objectContaining({ id: "org.reelvault.outside", state: "disabled" })]);

		// No manager call releases the plugin — only the lockfile fact changes, and
		// the derived status follows it rather than any in-memory copy.
		const lockfileStore = new PluginLockfileStore(serverConfig.paths.plugins);
		const lockfile = await lockfileStore.read();
		const record = lockfile.plugins["org.reelvault.outside"];
		if (!record) throw new Error("fixture record missing");
		Reflect.deleteProperty(record, "disabled");
		await lockfileStore.write(lockfile);

		expect(await manager.getStatus()).toEqual([]);
	});

	test("resolves a renamed installed directory through the manifest scan when the indexed directory is gone", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.moved", "1.0.0"), { source: "test" });
		expect(await manager.getPluginDirectoryName("org.reelvault.moved")).toBe("org.reelvault.moved");

		await rename(join(serverConfig.paths.plugins, "org.reelvault.moved"), join(serverConfig.paths.plugins, "moved-away"));

		expect(await manager.getPluginDirectoryName("org.reelvault.moved")).toBe("moved-away");
	});

	test("enabling a disabled plugin loads it again", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.reenable", "1.0.0"), { source: "test" });
		await manager.setEnabled("org.reelvault.reenable", false);
		readControl().events.length = 0;

		await manager.setEnabled("org.reelvault.reenable", true);

		expect(readControl().events).toEqual(["setup:org.reelvault.reenable"]);
		expect(await manager.getStatus()).toEqual([expect.objectContaining({ id: "org.reelvault.reenable", state: "enabled" })]);
	});

	test("disabling a plugin that is not installed is rejected", async () => {
		const manager = new PluginManager();

		await expect(manager.setEnabled("org.reelvault.unknown", false)).rejects.toMatchObject({
			category: "validation",
			code: "plugin.not_installed",
			params: { plugin: "org.reelvault.unknown" },
		});
	});

	test("a plugin that is not installed is not found, and leaves no failed card behind", async () => {
		const manager = new PluginManager();

		await expect(manager.reload("org.reelvault.absent")).rejects.toMatchObject({
			category: "not_found",
			code: "plugin.not_found",
		});
		await expect(manager.setEnabled("org.reelvault.absent", true)).rejects.toMatchObject({
			category: "not_found",
			code: "plugin.not_found",
		});

		expect((await manager.getStatus()).filter((status) => status.id === "org.reelvault.absent")).toEqual([]);
	});

	test("disabling an already disabled plugin changes nothing", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.idempotent", "1.0.0"), { source: "test" });
		await manager.setEnabled("org.reelvault.idempotent", false);
		readControl().events.length = 0;

		await manager.setEnabled("org.reelvault.idempotent", false);

		expect(readControl().events).toEqual([]);
		expect(await manager.getStatus()).toEqual([expect.objectContaining({ id: "org.reelvault.idempotent", state: "disabled" })]);
	});

	test("enabling a plugin whose setup fails leaves it failed, not disabled", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.broken", "1.0.0"), { source: "test" });
		await manager.setEnabled("org.reelvault.broken", false);
		readControl().failSetup.add("org.reelvault.broken@1.0.0");

		await expect(manager.setEnabled("org.reelvault.broken", true)).rejects.toMatchObject({
			category: "internal",
			code: "plugin.load_failed",
		});
		expect(await manager.getStatus()).toEqual([expect.objectContaining({ id: "org.reelvault.broken", state: "failed" })]);
	});
});

describe("PluginManager install failure reporting", () => {
	test("a package that fails to load reports a stable code, not the exception message", async () => {
		const manager = new PluginManager();
		readControl().failSetup.add("org.reelvault.broken@1.0.0");

		const result = await manager.installFromDirectory(await writePackage("org.reelvault.broken", "1.0.0"), { source: "test" });

		expect(result.state).toBe("failed");
		expect(result.errorCode).toBe("plugin.load_failed");
		expect(result.error).toBe("plugin.load_failed");
	});
});

describe("PluginManager unload and uninstall", () => {
	test("disabling a plugin whose onUnload throws still reports it disabled and surfaces the error", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.stuck", "1.0.0"), { source: "test" });
		readControl().failUnload.add("org.reelvault.stuck@1.0.0");

		await expect(manager.setEnabled("org.reelvault.stuck", false)).rejects.toMatchObject({
			category: "internal",
			code: "plugin.lifecycle_failed",
		});
		expect(await manager.getStatus()).toEqual([expect.objectContaining({ id: "org.reelvault.stuck", state: "disabled" })]);
	});

	test("unload runs the plugin's onUnload hook and removes it from the loaded registry", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.unloaded", "1.0.0"), { source: "test" });
		readControl().events.length = 0;

		await manager.unload("org.reelvault.unloaded");

		expect(readControl().events).toEqual(["unload:org.reelvault.unloaded"]);
		expect(manager.getPlugin("org.reelvault.unloaded")).toBeUndefined();
	});

	test("disabling a loaded plugin whose on-disk manifest was removed falls back to the lockfile identity", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.vanished", "1.0.0"), { source: "test" });
		const directory = await installedDirectory(manager, "org.reelvault.vanished");
		await rm(join(directory, "plugin.json"));

		await manager.setEnabled("org.reelvault.vanished", false);

		// The disabled entry is derived from the lockfile record alone — with the
		// manifest gone, the plugin id stands in for the name.
		expect(await manager.getStatus()).toEqual([
			expect.objectContaining({
				id: "org.reelvault.vanished",
				name: "org.reelvault.vanished",
				version: "1.0.0",
				state: "disabled",
			}),
		]);
	});

	test("reloading a disabled plugin leaves it unloaded", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.sleeping", "1.0.0"), { source: "test" });
		await manager.setEnabled("org.reelvault.sleeping", false);
		readControl().events.length = 0;

		await manager.reload("org.reelvault.sleeping");

		expect(readControl().events).toEqual([]);
		expect(await manager.getStatus()).toEqual([expect.objectContaining({ id: "org.reelvault.sleeping", state: "disabled" })]);
	});

	test("a real reload counts once for the plugin", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.counted", "1.0.0"), { source: "test" });
		expect(pluginRegistry.getReloadCount("org.reelvault.counted")).toBe(0);

		await manager.reload("org.reelvault.counted");

		expect(pluginRegistry.getReloadCount("org.reelvault.counted")).toBe(1);
	});

	test("uninstalling removes the package and its disabled state", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.gone", "1.0.0"), { source: "test" });
		const directory = await installedDirectory(manager, "org.reelvault.gone");
		await manager.setEnabled("org.reelvault.gone", false);

		await manager.uninstall("org.reelvault.gone");

		expect(await manager.getStatus()).toEqual([]);
		expect(existsSync(directory)).toBe(false);
	});

	test("uninstalling a plugin that failed to load clears its failed status", async () => {
		const manager = new PluginManager();
		readControl().failSetup.add("org.reelvault.doomed@1.0.0");
		await manager.installFromDirectory(await writePackage("org.reelvault.doomed", "1.0.0"), { source: "test" });
		expect(await manager.getStatus()).toEqual([expect.objectContaining({ id: "org.reelvault.doomed", state: "failed" })]);

		await manager.uninstall("org.reelvault.doomed");

		expect(await manager.getStatus()).toEqual([]);
	});
});

describe("PluginManager uninstall errors", () => {
	test("uninstalling refuses to delete the plugin data when the lockfile cannot be read", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.broken-lock", "1.0.0"), { source: "test" });
		const directory = await installedDirectory(manager, "org.reelvault.broken-lock");
		await writeFile(join(serverConfig.paths.plugins, "plugins.lock.json"), JSON.stringify({ plugins: "not a record" }));

		await expect(manager.uninstall("org.reelvault.broken-lock")).rejects.toMatchObject({
			category: "validation",
			code: "plugin.lockfile_invalid",
		});
		expect(existsSync(directory)).toBe(true);
	});
});

describe("PluginManager startup", () => {
	test("loadPlugins loads enabled plugins and leaves disabled ones unloaded", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.on", "1.0.0"), { source: "test" });
		await manager.installFromDirectory(await writePackage("org.reelvault.off", "1.0.0"), { source: "test" });
		await manager.setEnabled("org.reelvault.off", false);

		const afterRestart = restartedManager();
		await afterRestart.loadPlugins();

		expect(await afterRestart.getStatus()).toEqual([
			expect.objectContaining({ id: "org.reelvault.on", state: "enabled" }),
			expect.objectContaining({ id: "org.reelvault.off", state: "disabled" }),
		]);
	});

	test("loadPlugins shows a disabled plugin with its manifest name and the lockfile version", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.named", "3.1.0", { name: "Named fixture" }), { source: "test" });
		await manager.setEnabled("org.reelvault.named", false);

		const afterRestart = restartedManager();
		await afterRestart.loadPlugins();

		expect(await afterRestart.getStatus()).toEqual([
			expect.objectContaining({ id: "org.reelvault.named", name: "Named fixture", version: "3.1.0", state: "disabled" }),
		]);
	});

	test("loadPlugins falls back to the lockfile identity when a disabled plugin's manifest is unreadable", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.unreadable", "2.4.1"), { source: "test" });
		await manager.setEnabled("org.reelvault.unreadable", false);
		const directory = await installedDirectory(manager, "org.reelvault.unreadable");
		await rm(join(directory, "plugin.json"));

		const afterRestart = restartedManager();
		await afterRestart.loadPlugins();

		expect(await afterRestart.getStatus()).toEqual([
			expect.objectContaining({ id: "org.reelvault.unreadable", name: "org.reelvault.unreadable", version: "2.4.1", state: "disabled" }),
		]);
	});

	test("reloadAll unloads every plugin before loading it again", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.cycle", "1.0.0"), { source: "test" });
		readControl().events.length = 0;

		await manager.reloadAll();

		expect(readControl().events).toEqual(["unload:org.reelvault.cycle", "setup:org.reelvault.cycle"]);
	});
});

describe("PluginManager install and upgrade", () => {
	test("installing a fresh plugin activates it", async () => {
		const manager = new PluginManager();

		const result = await manager.installFromDirectory(await writePackage("org.reelvault.fresh", "1.0.0"), { source: "test" });

		expect(result).toMatchObject({
			pluginId: "org.reelvault.fresh",
			version: "1.0.0",
			direction: "install",
			state: "enabled",
			upgraded: false,
		});
		expect(readControl().events).toEqual(["setup:org.reelvault.fresh"]);
	});

	test("upgrading a disabled plugin keeps it disabled and unloaded", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.stays-off", "1.0.0"), { source: "test" });
		await manager.setEnabled("org.reelvault.stays-off", false);
		readControl().events.length = 0;

		await manager.installFromDirectory(await writePackage("org.reelvault.stays-off", "2.0.0"), { source: "test" });

		expect(await manager.getStatus()).toEqual([
			expect.objectContaining({ id: "org.reelvault.stays-off", version: "2.0.0", state: "disabled" }),
		]);
		expect(readControl().events).toEqual([]);
	});

	test("upgrading an enabled plugin loads the new version", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.moving", "1.0.0"), { source: "test" });
		readControl().events.length = 0;

		await manager.installFromDirectory(await writePackage("org.reelvault.moving", "2.0.0"), { source: "test" });

		expect(await manager.getStatus()).toEqual([
			expect.objectContaining({ id: "org.reelvault.moving", version: "2.0.0", state: "enabled" }),
		]);
		expect(readControl().events).toContain("setup:org.reelvault.moving");
	});

	test("a successful upgrade drops the rollback point once the new version loads", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.confirmed", "1.0.0"), { source: "test" });
		await manager.installFromDirectory(await writePackage("org.reelvault.confirmed", "2.0.0"), { source: "test" });

		const records = await manager.getInstalledRecords();
		const record = records.find((entry) => entry.id === "org.reelvault.confirmed")?.record;
		expect(record?.version).toBe("2.0.0");
		expect(record).not.toHaveProperty("previous");
	});

	test("an upgrade whose new version fails to load is rolled back to the previous version", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.reverted", "1.0.0"), { source: "test" });
		readControl().failSetup.add("org.reelvault.reverted@2.0.0");

		const result = await manager.installFromDirectory(await writePackage("org.reelvault.reverted", "2.0.0"), { source: "test" });

		expect(result).toMatchObject({
			pluginId: "org.reelvault.reverted",
			version: "1.0.0",
			previousVersion: "1.0.0",
			direction: "upgrade",
			state: "rolled_back",
			errorCode: "plugin.load_failed",
		});
		expect(await manager.getStatus()).toEqual([
			expect.objectContaining({ id: "org.reelvault.reverted", version: "1.0.0", state: "enabled" }),
		]);
	});

	test("enabling an upgrade that does not load restores the disabled version it replaced and keeps it disabled", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.undo", "1.0.0"), { source: "test" });
		await manager.setEnabled("org.reelvault.undo", false);
		await manager.installFromDirectory(await writePackage("org.reelvault.undo", "2.0.0"), { source: "test" });
		readControl().failSetup.add("org.reelvault.undo@2.0.0");

		await expect(manager.setEnabled("org.reelvault.undo", true)).rejects.toMatchObject({
			code: "plugin.upgrade_rolled_back",
			params: { pluginId: "org.reelvault.undo", version: "1.0.0" },
		});
		expect(await manager.getStatus()).toEqual([expect.objectContaining({ id: "org.reelvault.undo", version: "1.0.0", state: "disabled" })]);
	});

	test("enabling a plugin with no upgrade to undo rethrows the load failure", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.no-undo", "1.0.0"), { source: "test" });
		await manager.setEnabled("org.reelvault.no-undo", false);
		readControl().failSetup.add("org.reelvault.no-undo@1.0.0");

		await expect(manager.setEnabled("org.reelvault.no-undo", true)).rejects.toMatchObject({
			category: "internal",
			code: "plugin.load_failed",
		});
	});
});

describe("PluginManager status and integrity", () => {
	test("getStatus lists working plugins before failed ones, whatever their names", async () => {
		const manager = new PluginManager();
		readControl().failSetup.add("org.reelvault.zz-failing@1.0.0");
		await manager.installFromDirectory(await writePackage("org.reelvault.zz-failing", "1.0.0", { name: "Aardvark" }), { source: "test" });
		await manager.installFromDirectory(await writePackage("org.reelvault.aa-working", "1.0.0", { name: "Zebra" }), { source: "test" });

		expect((await manager.getStatus()).map((status) => [status.id, status.state])).toEqual([
			["org.reelvault.aa-working", "enabled"],
			["org.reelvault.zz-failing", "failed"],
		]);
	});

	test("getPackageDetails reports the installed record and the declared capabilities", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.details", "3.1.0"), { source: "test" });

		await expect(manager.getPackageDetails("org.reelvault.details")).resolves.toMatchObject({
			capabilities: ["eventHandler"],
			source: "test",
			integrityOk: true,
			cspDisabled: false,
			pinned: false,
		});
	});

	test("a package edited after install is refused at boot and stays reported at the next boot", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.tampered", "1.0.0"), { source: "test" });
		const directory = await installedDirectory(manager, "org.reelvault.tampered");
		const lockfilePath = join(serverConfig.paths.plugins, "plugins.lock.json");
		const lockfileBefore = await readFile(lockfilePath, "utf8");
		await writeFile(join(directory, "index.mjs"), `${entrySource("org.reelvault.tampered", "1.0.0", "")}\n// edited after install\n`);
		readControl().events.length = 0;

		const afterRestart = restartedManager();
		await afterRestart.loadPlugins();

		// The edited entry never ran: its setup would have recorded an event.
		expect(readControl().events).toEqual([]);
		expect(await afterRestart.getStatus()).toEqual([
			expect.objectContaining({ id: "org.reelvault.tampered", state: "failed", errorCode: "plugin.integrity_mismatch" }),
		]);
		await expect(afterRestart.getPackageDetails("org.reelvault.tampered")).resolves.toMatchObject({ integrityOk: false });

		const secondRestart = restartedManager();
		await secondRestart.loadPlugins();

		await expect(secondRestart.getPackageDetails("org.reelvault.tampered")).resolves.toMatchObject({ integrityOk: false });
		expect(await readFile(lockfilePath, "utf8")).toBe(lockfileBefore);
	});
});

describe("PluginManager config", () => {
	test("getPluginConfigDetails infers fields from the stored values and never echoes a secret", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.infer", "3.1.0"), { source: "test" });
		await manager.savePluginConfig("org.reelvault.infer", { apiKey: "secret-value", debug: true, retries: 2, theme: "dark" });

		const details = await manager.getPluginConfigDetails("org.reelvault.infer");

		expect(details).toMatchObject({ id: "org.reelvault.infer", version: "3.1.0" });
		expect(details.config).toEqual({ debug: true, retries: 2, theme: "dark" });
		expect(details.fields).toEqual([
			{ name: "apiKey", type: "secret", label: "Api Key", hasValue: true },
			{ name: "debug", type: "boolean", label: "Debug", default: true },
			{ name: "retries", type: "number", label: "Retries", default: 2 },
			{ name: "theme", type: "string", label: "Theme", default: "dark" },
		]);
	});

	test("getPluginConfigDetails reports an unset secret as having no value", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.unset", "1.0.0"), { source: "test" });
		await manager.savePluginConfig("org.reelvault.unset", { apiKey: "   " });

		const details = await manager.getPluginConfigDetails("org.reelvault.unset");

		expect(details.fields).toEqual([{ name: "apiKey", type: "secret", label: "Api Key", hasValue: false }]);
		expect(details.config).toEqual({});
	});

	test("savePluginConfig writes the patch, reloads the plugin and returns the refreshed details", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.saved", "1.0.0"), { source: "test" });
		readControl().events.length = 0;

		const details = await manager.savePluginConfig("org.reelvault.saved", { theme: "light" });

		expect(details.config).toEqual({ theme: "light" });
		expect(await storedConfig(manager, "org.reelvault.saved")).toEqual({ theme: "light" });
		expect(readControl().events).toEqual(["unload:org.reelvault.saved", "setup:org.reelvault.saved"]);
	});

	test("savePluginConfig maps a value the plugin rejects to a validation error naming the field and writes nothing", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.locale", "1.0.0", { exportMembers: LOCALE_CONFIG }), {
			source: "test",
		});

		const failure = await manager.savePluginConfig("org.reelvault.locale", { language: "not a locale" }).catch((error: unknown) => error);

		expect(failure).toMatchObject({ category: "validation", code: "plugin.config_invalid", params: { field: "language" } });
		expect(existsSync(join(await installedDirectory(manager, "org.reelvault.locale"), "config.json"))).toBe(false);
	});

	test("savePluginConfig refuses to save a required secret that is still blank and writes nothing", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.required", "1.0.0", { exportMembers: REQUIRED_API_KEY_CONFIG }), {
			source: "test",
		});

		const failure = await manager.savePluginConfig("org.reelvault.required", { apiKey: "   " }).catch((error: unknown) => error);

		expect(failure).toMatchObject({ category: "validation", code: "plugin.config_invalid", params: { field: "apiKey" } });
		expect(existsSync(join(await installedDirectory(manager, "org.reelvault.required"), "config.json"))).toBe(false);
	});
});

describe("PluginManager config writes and validation", () => {
	test("a required secret saved with a value is accepted, reported as present and never returned", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.filled", "1.0.0", { exportMembers: REQUIRED_API_KEY_CONFIG }), {
			source: "test",
		});

		await manager.savePluginConfig("org.reelvault.filled", { apiKey: "key" });

		const details = await manager.getPluginConfigDetails("org.reelvault.filled");
		expect(details.fields).toContainEqual(expect.objectContaining({ name: "apiKey", type: "secret", hasValue: true }));
		expect(details.config).not.toHaveProperty("apiKey");
	});

	test("a partial save keeps a required secret that was stored earlier", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.kept", "1.0.0", { exportMembers: API_KEY_AND_THEME_CONFIG }), {
			source: "test",
		});
		await manager.savePluginConfig("org.reelvault.kept", { apiKey: "stored" });

		await manager.savePluginConfig("org.reelvault.kept", { theme: "light" });

		const stored = await storedConfig(manager, "org.reelvault.kept");
		expect(Object.keys(stored)).toEqual(["apiKey", "theme"]);
		expect(stored.theme).toBe("light");
		// The secret is sealed on disk, and the merged config still opens it for the plugin.
		expect(JSON.stringify(stored)).not.toContain("stored");
		expect((await manager.getPluginConfigDetails("org.reelvault.kept")).fields).toContainEqual(
			expect.objectContaining({ name: "apiKey", type: "secret", hasValue: true }),
		);
	});

	test("getPluginConfigDetails reports a plugin with no installed package as not found with its id", async () => {
		const manager = new PluginManager();

		await expect(manager.getPluginConfigDetails("org.reelvault.absent-config")).rejects.toMatchObject({
			category: "not_found",
			code: "plugin.not_found",
			params: { pluginId: "org.reelvault.absent-config" },
		});
	});

	test("savePluginConfig names the field in a wrapped validation error and writes nothing", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.wrapped", "1.0.0", { exportMembers: WRAPPED_LOCALE_CONFIG }), {
			source: "test",
		});

		const failure = await manager.savePluginConfig("org.reelvault.wrapped", { language: "not a locale" }).catch((error: unknown) => error);

		expect(failure).toMatchObject({ category: "validation", code: "plugin.config_invalid", params: { field: "language" } });
		expect(existsSync(join(await installedDirectory(manager, "org.reelvault.wrapped"), "config.json"))).toBe(false);
	});

	test("a plugin declaring no descriptors still shows stored keys as inferred fields", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.empty-schema", "1.0.0", { exportMembers: EMPTY_CONFIG }), {
			source: "test",
		});
		await writeFile(
			join(await installedDirectory(manager, "org.reelvault.empty-schema"), "config.json"),
			JSON.stringify({ theme: "dark" }),
		);

		const details = await manager.getPluginConfigDetails("org.reelvault.empty-schema");

		expect(details.fields).toEqual([{ name: "theme", type: "string", label: "Theme", default: "dark" }]);
	});

	test("resetPluginConfig removes every stored key when the caller names none", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.reset-all", "1.0.0"), { source: "test" });
		await manager.savePluginConfig("org.reelvault.reset-all", { theme: "dark", retries: 2 });

		await manager.resetPluginConfig("org.reelvault.reset-all");

		expect(await storedConfig(manager, "org.reelvault.reset-all")).toEqual({});
	});
});

describe("PluginManager contributions", () => {
	test("reports the runtime snapshot while loaded and reads the manifest from disk after unload", async () => {
		const manager = new PluginManager();
		await manager.installFromDirectory(await writePackage("org.reelvault.contributions", "1.0.0"), { source: "test" });

		expect(manager.getRuntimeContributions("org.reelvault.contributions")).toEqual({
			routes: [],
			events: [],
			jobs: [],
			operations: [],
			providers: [],
		});
		expect((await manager.getManifest("org.reelvault.contributions")).version).toBe("1.0.0");

		await manager.unload("org.reelvault.contributions");

		expect(manager.getRuntimeContributions("org.reelvault.contributions")).toBeUndefined();
		expect((await manager.getManifest("org.reelvault.contributions")).id).toBe("org.reelvault.contributions");
	});

	test("reports an id that is neither loaded nor installed as not found", async () => {
		const manager = new PluginManager();

		await expect(manager.getManifest("org.reelvault.absent-contributions")).rejects.toMatchObject({
			category: "not_found",
			code: "plugin.not_found",
			params: { pluginId: "org.reelvault.absent-contributions" },
		});
	});
});

describe("PluginManager lockfile store", () => {
	test("loader and installer share one lockfile store, so a same-size rewrite at the cached mtime is seen at once", async () => {
		const lockfileStore = new PluginLockfileStore(serverConfig.paths.plugins);
		const manager = new PluginManager(lockfileStore);
		const pluginId = "org.reelvault.shared-store";
		await manager.installFromDirectory(await writePackage(pluginId, "1.0.0"), { source: "test" });
		await manager.unload(pluginId);

		// A whole-second mtime survives the restore below exactly, so size+mtime match the primed cache.
		const lockfilePath = join(serverConfig.paths.plugins, "plugins.lock.json");
		const fixedMtime = new Date("2026-01-01T00:00:00.000Z");
		await utimes(lockfilePath, fixedMtime, fixedMtime);
		expect(await manager.getPluginDirectoryName(pluginId)).toBe(pluginId);
		expect((await manager.getInstalledRecords())[0]?.record.directory).toBe(pluginId);

		const relocatedDirectory = "org.reelvault.relocatedir1";
		await cp(join(serverConfig.paths.plugins, pluginId), join(serverConfig.paths.plugins, relocatedDirectory), { recursive: true });
		const lockfile = await lockfileStore.read();
		const record = lockfile.plugins[pluginId];
		if (!record) throw new Error("fixture record missing");
		record.directory = relocatedDirectory;
		await lockfileStore.write(lockfile);
		await utimes(lockfilePath, fixedMtime, fixedMtime);

		expect(await manager.getPluginDirectoryName(pluginId)).toBe(relocatedDirectory);
		const records = await manager.getInstalledRecords();
		expect(records).toHaveLength(1);
		expect(records[0]?.record.directory).toBe(relocatedDirectory);
	});
});

describe("plugin lifecycle guard", () => {
	test("a timed-out operation reports its code and blocks later lifecycle work", async () => {
		const config = new PluginConfig();
		const lockfileStore = new PluginLockfileStore(serverConfig.paths.plugins);
		const state: PluginManagerState = {
			logger: createLogger("PluginManagerTest"),
			config,
			registry: pluginRegistry,
			loader: new PluginLoader(config, pluginRegistry, serverConfig.paths.plugins, lockfileStore),
			installer: new PluginInstaller(serverConfig.paths.plugins, lockfileStore),
			lockfileStore,
			lifecycleMutex: new KeyedMutex(),
			integrityIssues: new Set(),
			integrityVerified: new Set(),
			lifecycleTimedOut: false,
		};

		await expect(runLifecycle(state, () => Promise.reject(new PromiseTimeoutError("plugin lifecycle")))).rejects.toMatchObject({
			category: "timeout",
			code: "plugin.lifecycle_timeout",
		});

		await expect(runLifecycle(state, () => Promise.resolve("later"))).rejects.toMatchObject({
			category: "timeout",
			code: "plugin.lifecycle_unavailable",
		});
	});
});

/**
 * Reports the thread the plugin ran on. The main thread is 0; any Worker has a
 * positive id, so the report file is the proof of where the code was hosted.
 */
function threadReportSource(reportPath: string): string {
	return `import { appendFileSync } from "node:fs";
import { threadId } from "node:worker_threads";

appendFileSync(${JSON.stringify(reportPath)}, threadId + "\\n");

export default {
	async setup() {},
};
`;
}

async function reportedThreadIds(reportPath: string): Promise<number[]> {
	const content = await readFile(reportPath, "utf8").catch(() => "");

	return content
		.split("\n")
		.filter((line) => line.length > 0)
		.map(Number);
}

describe("PluginManager plugin isolation", () => {
	afterEach(() => {
		systemSettingsStore.deleteRuntimeValues(["plugins.isolation"]);
	});

	/** Runs one case on a real manager and unloads it (terminating any Worker) while its record still exists. */
	async function withManager(run: (manager: PluginManager) => Promise<void>): Promise<void> {
		const manager = new PluginManager();
		try {
			await run(manager);
		} finally {
			await manager.shutdown();
		}
	}

	async function installThreadReporter(manager: PluginManager, pluginId: string, manifest: Record<string, unknown>): Promise<string> {
		const reportPath = join(sourcesRoot, `${pluginId}-threads.log`);
		await manager.installFromDirectory(await writePackage(pluginId, "1.0.0", { manifest, source: threadReportSource(reportPath) }), {
			source: "test",
		});

		return reportPath;
	}

	test("a manifest that opts into worker isolation is hosted in a Worker", async () => {
		const terminationsBefore = pluginRegistry.getWorkerTerminations();
		await withManager(async (manager) => {
			const pluginId = "org.reelvault.worker-optin";
			const reportPath = await installThreadReporter(manager, pluginId, { isolation: "worker" });

			expect(pluginRegistry.getRuntimeMode(pluginId)).toBe("worker");
			expect((await manager.getStatus()).find((status) => status.id === pluginId)?.runtimeMode).toBe("worker");
			// The plugin itself ran off the main thread - an in-process import would report 0.
			const threadIds = await reportedThreadIds(reportPath);
			expect(threadIds).toHaveLength(1);
			expect(threadIds[0]).not.toBe(0);
		});
		// Shutdown terminated the Worker and the loader reported it once for the metrics.
		expect(pluginRegistry.getWorkerTerminations()).toBe(terminationsBefore + 1);
	});

	test("a manifest without the opt-in stays in the server process", async () => {
		await withManager(async (manager) => {
			const pluginId = "org.reelvault.in-process-default";
			const reportPath = await installThreadReporter(manager, pluginId, {});

			expect(pluginRegistry.getRuntimeMode(pluginId)).toBe("in-process");
			expect((await manager.getStatus()).find((status) => status.id === pluginId)?.runtimeMode).toBe("in-process");
			expect((await reportedThreadIds(reportPath))[0]).toBe(0);
		});
	});

	test("the in-process policy keeps an opting-in manifest in the server process", async () => {
		systemSettingsStore.setRuntimeValue("plugins.isolation", "in-process");

		await withManager(async (manager) => {
			const pluginId = "org.reelvault.worker-forced-in-process";
			const reportPath = await installThreadReporter(manager, pluginId, { isolation: "worker" });

			expect(pluginRegistry.getRuntimeMode(pluginId)).toBe("in-process");
			expect((await reportedThreadIds(reportPath))[0]).toBe(0);
		});
	});
});
