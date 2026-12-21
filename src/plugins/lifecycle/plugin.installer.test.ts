import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, open, rename, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { file, write } from "bun";

import { removeTree } from "@/utils/filesystem/directory.utils";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { PluginLockfileStore } from "./installer/lockfile.store";
import { PluginInstaller } from "./plugin.installer";

const temporaryDirectories: string[] = [];
const SHA256_INTEGRITY_REGEX = /^sha256-/;

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map(async (directory) => await removeTree(directory)));
});

describe("plugin installer", () => {
	test("installs a verified unpacked plugin atomically and records its integrity", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		await writePlugin(source, "org.reelvault.installed");

		const installed = await new PluginInstaller(pluginsDirectory).install(source);

		expect(installed).toMatchObject({
			id: "org.reelvault.installed",
			directory: join(pluginsDirectory, "org.reelvault.installed"),
			record: { directory: "org.reelvault.installed", version: "1.0.0", source, integrity: expect.stringMatching(SHA256_INTEGRITY_REGEX) },
		});
		expect(await file(join(pluginsDirectory, "org.reelvault.installed", "index.mjs")).text()).toContain("setup");
		expect(await file(join(pluginsDirectory, "plugins.lock.json")).json()).toMatchObject({
			version: 1,
			plugins: { "org.reelvault.installed": { version: "1.0.0", integrity: expect.stringMatching(SHA256_INTEGRITY_REGEX) } },
		});
	});

	test("does not overwrite an installed plugin or mutate the lockfile", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		await writePlugin(source, "org.reelvault.duplicate");
		const installer = new PluginInstaller(pluginsDirectory);
		await installer.install(source);
		const initialLockfile = await file(join(pluginsDirectory, "plugins.lock.json")).text();

		await expect(installer.install(source)).rejects.toMatchObject({ category: "validation", code: "plugin.already_installed" });
		expect(await file(join(pluginsDirectory, "plugins.lock.json")).text()).toBe(initialLockfile);
	});

	test("rejects invalid manifests and symbolic links before installing", async () => {
		const root = await createRoot();
		const invalidSource = join(root, "invalid");
		const linkedSource = join(root, "linked");
		const pluginsDirectory = join(root, "plugins");
		await writePlugin(invalidSource, "org.reelvault.invalid", "../escape.mjs");
		await writePlugin(linkedSource, "org.reelvault.linked");
		await symlink(join(linkedSource, "index.mjs"), join(linkedSource, "linked-entry.mjs"));
		const installer = new PluginInstaller(pluginsDirectory);

		await expect(installer.install(invalidSource)).rejects.toMatchObject({ category: "validation", code: "plugin.field_path_invalid" });
		await expect(installer.install(linkedSource)).rejects.toMatchObject({ category: "validation", code: "plugin.package_symlink_invalid" });
		expect(await file(join(pluginsDirectory, "plugins.lock.json")).exists()).toBeFalse();
	});

	test("rejects a source directory that overlaps with the plugins directory", async () => {
		const root = await createRoot();
		const pluginsDirectory = join(root, "plugins");
		const source = join(pluginsDirectory, "source");
		await writePlugin(source, "org.reelvault.overlap");

		await expect(new PluginInstaller(pluginsDirectory).install(source)).rejects.toMatchObject({
			category: "validation",
			code: "plugin.source_overlaps_plugins_directory",
		});
	});

	test("lists, verifies, and uninstalls only the plugin recorded in the lockfile", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		await writePlugin(source, "org.reelvault.managed");
		const installer = new PluginInstaller(pluginsDirectory);
		await installer.install(source);

		await expect(installer.list()).resolves.toMatchObject([{ id: "org.reelvault.managed", record: { version: "1.0.0" } }]);
		await expect(installer.checkIntegrity()).resolves.toEqual([]);
		await expect(installer.uninstall("org.reelvault.managed")).resolves.toMatchObject({ version: "1.0.0" });
		expect(existsSync(join(pluginsDirectory, "org.reelvault.managed"))).toBeFalse();
		await expect(installer.list()).resolves.toEqual([]);
	});
});

describe("plugin installer: disabled flag in the lockfile", () => {
	test("persists the disabled flag in the lockfile and keeps the record verifiable", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		await writePlugin(source, "org.reelvault.toggled");
		const installer = new PluginInstaller(pluginsDirectory);
		await installer.install(source);

		await installer.setDisabled("org.reelvault.toggled", true);
		await expect(installer.getDisabledIds()).resolves.toEqual(new Set(["org.reelvault.toggled"]));
		await expect(installer.list()).resolves.toMatchObject([{ id: "org.reelvault.toggled", record: { disabled: true } }]);
		// Integrity covers the package files, not the lockfile flag — a disabled
		// plugin must still verify.
		await expect(installer.checkIntegrity()).resolves.toEqual([]);

		await installer.setDisabled("org.reelvault.toggled", true);
		await expect(installer.getDisabledIds()).resolves.toEqual(new Set(["org.reelvault.toggled"]));
		await installer.setDisabled("org.reelvault.toggled", false);
		await expect(installer.getDisabledIds()).resolves.toEqual(new Set());
		await expect(installer.list()).resolves.toMatchObject([{ id: "org.reelvault.toggled", record: { disabled: false } }]);

		await expect(installer.setDisabled("org.reelvault.missing", true)).rejects.toMatchObject({ code: "plugin.not_installed" });
	});

	test("detects an installed package whose content no longer matches its lockfile", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		await writePlugin(source, "org.reelvault.changed");
		const installer = new PluginInstaller(pluginsDirectory);
		await installer.install(source);
		await write(join(pluginsDirectory, "org.reelvault.changed", "index.mjs"), "export default { setup() { return true; } };\n");

		await expect(installer.checkIntegrity()).resolves.toEqual(["org.reelvault.changed"]);
	});

	test("excludes the mutable admin config.json from package integrity", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		await writePlugin(source, "org.reelvault.mutable-config");
		const installer = new PluginInstaller(pluginsDirectory);
		await installer.install(source);

		// config.json is admin-owned runtime state — writing it (or rotating a
		// secret in it) must not make the package look tampered with.
		await write(join(pluginsDirectory, "org.reelvault.mutable-config", "config.json"), '{"apiKey":"secret"}\n');
		await expect(installer.checkIntegrity()).resolves.toEqual([]);
		await write(join(pluginsDirectory, "org.reelvault.mutable-config", "config.json"), '{"apiKey":"rotated"}\n');
		await expect(installer.checkIntegrity()).resolves.toEqual([]);
	});

	test("checkIntegrity reports an out-of-band package change without rewriting its record", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		await writePlugin(source, "org.reelvault.reconcile");
		const installer = new PluginInstaller(pluginsDirectory);
		await installer.install(source);
		await expect(installer.checkIntegrity()).resolves.toEqual([]);
		const lockfileBefore = await file(join(pluginsDirectory, "plugins.lock.json")).text();

		await write(join(pluginsDirectory, "org.reelvault.reconcile", "index.mjs"), "export default { setup() { return 2; } };\n");

		await expect(installer.checkIntegrity()).resolves.toEqual(["org.reelvault.reconcile"]);
		// The recorded integrity still describes the installed bytes, so the mismatch is
		// reported again on the next check instead of being accepted once and forgotten.
		expect(await file(join(pluginsDirectory, "plugins.lock.json")).text()).toBe(lockfileBefore);
		await expect(installer.checkIntegrity()).resolves.toEqual(["org.reelvault.reconcile"]);
	});

	test("checkIntegrity reports a package whose directory is gone and still verifies the others", async () => {
		const root = await createRoot();
		const goneSource = join(root, "gone-source");
		const keptSource = join(root, "kept-source");
		const pluginsDirectory = join(root, "plugins");
		await writePlugin(goneSource, "org.reelvault.gone-package");
		await writePlugin(keptSource, "org.reelvault.kept-package");
		const installer = new PluginInstaller(pluginsDirectory);
		await installer.install(goneSource);
		await installer.install(keptSource);
		await removeTree(join(pluginsDirectory, "org.reelvault.gone-package"));

		await expect(installer.checkIntegrity()).resolves.toEqual(["org.reelvault.gone-package"]);
	});
});

describe("plugin installer: atomic upgrade", () => {
	test("upgrades an installed plugin atomically and records the catalog source", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		await writePlugin(source, "org.reelvault.upgrade");
		const installer = new PluginInstaller(pluginsDirectory);
		await installer.install(source);

		await write(
			join(source, "plugin.json"),
			JSON.stringify({
				id: "org.reelvault.upgrade",
				name: "org.reelvault.upgrade",
				version: "2.0.0",
				entry: "./index.mjs",
				capabilities: ["eventHandler"],
			}),
		);
		const upgraded = await installer.install(source, { upgrade: true, source: "catalog:repo:org.reelvault.upgrade@2.0.0" });

		expect(upgraded.record).toMatchObject({ version: "2.0.0", source: "catalog:repo:org.reelvault.upgrade@2.0.0" });
		expect(await file(join(pluginsDirectory, "plugins.lock.json")).json()).toMatchObject({
			version: 1,
			plugins: { "org.reelvault.upgrade": { version: "2.0.0" } },
		});
		await expect(installer.checkIntegrity()).resolves.toEqual([]);
		expect(await file(join(pluginsDirectory, "org.reelvault.upgrade", "plugin.json")).json()).toMatchObject({ version: "2.0.0" });
		// The replaced package is kept as the rollback point until the upgrade is confirmed.
		expect(await file(join(pluginsDirectory, "plugins.lock.json")).json()).toMatchObject({
			plugins: { "org.reelvault.upgrade": { previous: { version: "1.0.0" } } },
		});
		expect(await backupDirectories(pluginsDirectory)).toHaveLength(1);
	});

	test("keeps the admin config.json on uninstall and restores it when the plugin is installed again", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		await writePlugin(source, "org.reelvault.reinstall");
		const installer = new PluginInstaller(pluginsDirectory);
		await installer.install(source);
		await write(join(pluginsDirectory, "org.reelvault.reinstall", "config.json"), '{"apiKey":"secret"}\n');

		await installer.uninstall("org.reelvault.reinstall");
		expect(await file(join(pluginsDirectory, ".config-backups", "org.reelvault.reinstall.json")).json()).toEqual({ apiKey: "secret" });

		await installer.install(source);

		expect(await file(join(pluginsDirectory, "org.reelvault.reinstall", "config.json")).json()).toEqual({ apiKey: "secret" });
		expect(await file(join(pluginsDirectory, ".config-backups", "org.reelvault.reinstall.json")).exists()).toBe(false);
	});

	test("preserves an admin config.json across a same-version upgrade", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		await writePlugin(source, "org.reelvault.config");
		const installer = new PluginInstaller(pluginsDirectory);
		await installer.install(source);
		await write(join(pluginsDirectory, "org.reelvault.config", "config.json"), '{"apiKey":"secret"}\n');

		// Same version, new build — the admin config must survive the directory swap.
		await write(join(source, "index.mjs"), "export default { setup() { return 2; } };\n");
		await installer.install(source, { upgrade: true });

		expect(await file(join(pluginsDirectory, "org.reelvault.config", "config.json")).json()).toEqual({ apiKey: "secret" });
		expect(await file(join(pluginsDirectory, "org.reelvault.config", "index.mjs")).text()).toContain("return 2");
	});
});

describe("plugin installer: rollback after a failed upgrade", () => {
	test("rolls back the previous installation when an upgrade fails", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		await writePlugin(source, "org.reelvault.rollback");
		const installer = new PluginInstaller(pluginsDirectory);
		const initialInstall = await installer.install(source);

		// A symlink in the staging copy fails the post-copy safety net mid-upgrade.
		await write(
			join(source, "plugin.json"),
			JSON.stringify({
				id: "org.reelvault.rollback",
				name: "org.reelvault.rollback",
				version: "2.0.0",
				entry: "./index.mjs",
				capabilities: ["eventHandler"],
			}),
		);
		await symlink(join(source, "plugin.json"), join(source, "linked.mjs"));

		await expect(installer.install(source, { upgrade: true })).rejects.toMatchObject({
			category: "validation",
			code: "plugin.package_symlink_invalid",
		});
		const lockfile = await file(join(pluginsDirectory, "plugins.lock.json")).json();
		expect(lockfile.plugins["org.reelvault.rollback"]).toMatchObject({ version: initialInstall.record.version });
		expect(await file(join(pluginsDirectory, "org.reelvault.rollback", "plugin.json")).json()).toMatchObject({ version: "1.0.0" });
	});
	test("upgrades a manually named directory in place instead of creating a second one", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		await writePlugin(source, "org.reelvault.manual");

		// Manually dropped package: directory name differs from the manifest id.
		const manualDirectory = join(pluginsDirectory, "manual-name");
		await mkdir(manualDirectory, { recursive: true });
		await write(
			join(manualDirectory, "plugin.json"),
			JSON.stringify({
				id: "org.reelvault.manual",
				name: "Manual",
				version: "0.9.0",
				entry: "./index.mjs",
				capabilities: ["eventHandler"],
			}),
		);
		await write(join(manualDirectory, "index.mjs"), "export default { setup() {} };\n");

		const installer = new PluginInstaller(pluginsDirectory);
		const installed = await installer.install(source, { upgrade: true });

		expect(installed.directory).toBe(manualDirectory);
		expect(await file(join(manualDirectory, "plugin.json")).json()).toMatchObject({ version: "1.0.0" });
		// No second directory for the same id.
		expect(existsSync(join(pluginsDirectory, "org.reelvault.manual"))).toBeFalse();
		expect(await file(join(pluginsDirectory, "plugins.lock.json")).json()).toMatchObject({
			plugins: { "org.reelvault.manual": { directory: "manual-name", version: "1.0.0" } },
		});
		// The differently-named record still verifies and uninstalls.
		await expect(installer.checkIntegrity()).resolves.toEqual([]);
		await installer.uninstall("org.reelvault.manual");
		expect(existsSync(manualDirectory)).toBeFalse();
	});

	test("refuses a non-upgrade install when the id lives in a differently named directory", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		await writePlugin(source, "org.reelvault.manual-guard");
		const manualDirectory = join(pluginsDirectory, "manual-guard");
		await writePlugin(manualDirectory, "org.reelvault.manual-guard");

		await expect(new PluginInstaller(pluginsDirectory).install(source)).rejects.toMatchObject({
			category: "validation",
			code: "plugin.already_installed",
		});
		expect(await file(join(manualDirectory, "plugin.json")).exists()).toBeTrue();
		expect(existsSync(join(pluginsDirectory, "org.reelvault.manual-guard"))).toBeFalse();
	});

	test("removes a stale duplicate directory carrying the same plugin id", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		await writePlugin(source, "org.reelvault.dedupe");
		const installer = new PluginInstaller(pluginsDirectory);
		await installer.install(source);

		const duplicate = join(pluginsDirectory, "stale-duplicate");
		await writePlugin(duplicate, "org.reelvault.dedupe");

		await installer.install(source, { upgrade: true });

		expect(existsSync(duplicate)).toBeFalse();
		expect(await file(join(pluginsDirectory, "org.reelvault.dedupe", "plugin.json")).exists()).toBeTrue();
	});
});

/** Adds a read-only subtree to a package, so removing the tree that contains it fails. */
async function sealDirectory(directory: string): Promise<void> {
	await mkdir(join(directory, "sealed"), { recursive: true });
	await write(join(directory, "sealed", "data.txt"), "sealed payload\n");
	await chmod(join(directory, "sealed"), 0o555);
}

async function createRoot(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "reelvault-plugin-installer-"));
	temporaryDirectories.push(root);

	return root;
}

async function writePlugin(directory: string, id: string, entry = "./index.mjs"): Promise<void> {
	await mkdir(directory, { recursive: true });
	await write(
		join(directory, "plugin.json"),
		JSON.stringify({
			id,
			name: id,
			version: "1.0.0",
			entry,
			capabilities: ["eventHandler"],
		}),
	);
	await write(join(directory, "index.mjs"), "export default { setup() {} };\n");
}

describe("plugin installer rollback point", () => {
	test("keeps the replaced package until the upgrade is confirmed, then removes it", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		const installer = new PluginInstaller(pluginsDirectory);
		await writePlugin(source, "org.reelvault.confirm");
		await installer.install(source);
		await writeVersion(source, "org.reelvault.confirm", "2.0.0");
		await installer.install(source, { upgrade: true });

		expect(await backupDirectories(pluginsDirectory)).toHaveLength(1);
		await expect(installer.confirmUpgrade("org.reelvault.confirm")).resolves.toBe(true);
		expect(await backupDirectories(pluginsDirectory)).toEqual([]);
		expect(await file(join(pluginsDirectory, "plugins.lock.json")).json()).toMatchObject({
			plugins: { "org.reelvault.confirm": { version: "2.0.0" } },
		});
		await expect(installer.confirmUpgrade("org.reelvault.confirm")).resolves.toBe(false);
	});

	test("rolls back to the replaced package and keeps the configuration saved after the upgrade", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		const installer = new PluginInstaller(pluginsDirectory);
		await writePlugin(source, "org.reelvault.rollback");
		await installer.install(source);
		await writeVersion(source, "org.reelvault.rollback", "2.0.0");
		await installer.install(source, { upgrade: true });
		await write(join(pluginsDirectory, "org.reelvault.rollback", "config.json"), JSON.stringify({ apiKey: "saved-after-upgrade" }));

		const restored = await installer.rollbackUpgrade("org.reelvault.rollback");

		expect(restored).toMatchObject({ version: "1.0.0", directory: "org.reelvault.rollback" });
		expect(restored?.previous).toBeUndefined();
		expect(await file(join(pluginsDirectory, "org.reelvault.rollback", "plugin.json")).json()).toMatchObject({ version: "1.0.0" });
		expect(await file(join(pluginsDirectory, "org.reelvault.rollback", "config.json")).json()).toEqual({ apiKey: "saved-after-upgrade" });
		expect(await backupDirectories(pluginsDirectory)).toEqual([]);
		await expect(installer.checkIntegrity()).resolves.toEqual([]);
	});

	test("restores both packages and the lockfile when preserving the configuration fails after the swap", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		const installer = new PluginInstaller(pluginsDirectory);
		await writePlugin(source, "org.reelvault.rollback-restore");
		await installer.install(source);
		await writeVersion(source, "org.reelvault.rollback-restore", "2.0.0");
		await installer.install(source, { upgrade: true });
		await write(join(pluginsDirectory, "org.reelvault.rollback-restore", "config.json"), JSON.stringify({ apiKey: "saved-after-upgrade" }));
		const lockfileBefore = await file(join(pluginsDirectory, "plugins.lock.json")).text();
		// The previous package's config path is a directory, so preserving the failed build's
		// config onto it fails after the directories have already been swapped.
		const [backupName] = await backupDirectories(pluginsDirectory);
		const backup = join(pluginsDirectory, backupName ?? "");
		await mkdir(join(backup, "config.json"), { recursive: true });

		await expect(installer.rollbackUpgrade("org.reelvault.rollback-restore")).rejects.toMatchObject({ code: "EISDIR" });

		expect(await file(join(pluginsDirectory, "plugins.lock.json")).text()).toBe(lockfileBefore);
		expect(await file(join(pluginsDirectory, "org.reelvault.rollback-restore", "plugin.json")).json()).toMatchObject({ version: "2.0.0" });
		expect(await file(join(pluginsDirectory, "org.reelvault.rollback-restore", "config.json")).json()).toEqual({
			apiKey: "saved-after-upgrade",
		});
		expect(await backupDirectories(pluginsDirectory)).toHaveLength(1);
		expect(await failedDirectories(pluginsDirectory)).toEqual([]);

		await removeTree(join(backup, "config.json"));
		const restored = await installer.rollbackUpgrade("org.reelvault.rollback-restore");

		expect(restored).toMatchObject({ version: "1.0.0" });
		expect(await file(join(pluginsDirectory, "org.reelvault.rollback-restore", "config.json")).json()).toEqual({
			apiKey: "saved-after-upgrade",
		});
		await expect(installer.checkIntegrity()).resolves.toEqual([]);
	});
});

describe("plugin installer: rollback failures after the swap", () => {
	test("a rollback whose lockfile write fails restores both packages and can be retried without a restart", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		const installer = new PluginInstaller(pluginsDirectory);
		await writePlugin(source, "org.reelvault.rollback-retry");
		await installer.install(source);
		await writeVersion(source, "org.reelvault.rollback-retry", "2.0.0");
		await installer.install(source, { upgrade: true });
		await write(join(pluginsDirectory, "org.reelvault.rollback-retry", "config.json"), JSON.stringify({ apiKey: "saved-after-upgrade" }));
		const lockfileBefore = await file(join(pluginsDirectory, "plugins.lock.json")).text();
		const writeFailure = new Error("lockfile write failed");
		const stub = stubMethod(PluginLockfileStore.prototype, "write", () => {
			throw writeFailure;
		});

		try {
			await expect(installer.rollbackUpgrade("org.reelvault.rollback-retry")).rejects.toBe(writeFailure);
		} finally {
			stub.restore();
		}

		expect(await file(join(pluginsDirectory, "plugins.lock.json")).text()).toBe(lockfileBefore);
		expect(await file(join(pluginsDirectory, "org.reelvault.rollback-retry", "plugin.json")).json()).toMatchObject({ version: "2.0.0" });
		expect(await backupDirectories(pluginsDirectory)).toHaveLength(1);
		expect(await failedDirectories(pluginsDirectory)).toEqual([]);

		const restored = await installer.rollbackUpgrade("org.reelvault.rollback-retry");

		expect(restored).toMatchObject({ version: "1.0.0" });
		expect(await file(join(pluginsDirectory, "org.reelvault.rollback-retry", "config.json")).json()).toEqual({
			apiKey: "saved-after-upgrade",
		});
		await expect(installer.checkIntegrity()).resolves.toEqual([]);
	});

	test("a rollback whose failed copy cannot be removed still returns the restored previous version", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		const installer = new PluginInstaller(pluginsDirectory);
		await writePlugin(source, "org.reelvault.rollback-cleanup");
		await installer.install(source);
		await writeVersion(source, "org.reelvault.rollback-cleanup", "2.0.0");
		await installer.install(source, { upgrade: true });
		await write(join(pluginsDirectory, "org.reelvault.rollback-cleanup", "config.json"), JSON.stringify({ apiKey: "saved-after-upgrade" }));
		const sealed = join(pluginsDirectory, "org.reelvault.rollback-cleanup", "sealed");
		await mkdir(sealed, { recursive: true });
		await write(join(sealed, "data.txt"), "sealed payload\n");
		await chmod(sealed, 0o555);

		const restored = await installer.rollbackUpgrade("org.reelvault.rollback-cleanup");

		expect(restored).toMatchObject({ version: "1.0.0" });
		expect(await file(join(pluginsDirectory, "org.reelvault.rollback-cleanup", "plugin.json")).json()).toMatchObject({ version: "1.0.0" });
		expect(await file(join(pluginsDirectory, "org.reelvault.rollback-cleanup", "config.json")).json()).toEqual({
			apiKey: "saved-after-upgrade",
		});
		await expect(installer.checkIntegrity()).resolves.toEqual([]);
		expect(await failedDirectories(pluginsDirectory)).toHaveLength(1);
		const [failedName] = await failedDirectories(pluginsDirectory);
		await chmod(join(pluginsDirectory, failedName ?? "", "sealed"), 0o755);
	});

	test("a rollback whose restore rename fails keeps the original failure as the cause and still attempts the other rename", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		const installer = new PluginInstaller(pluginsDirectory);
		await writePlugin(source, "org.reelvault.rollback-restore-fails");
		await installer.install(source);
		await writeVersion(source, "org.reelvault.rollback-restore-fails", "2.0.0");
		await installer.install(source, { upgrade: true });
		const lockfileBefore = await file(join(pluginsDirectory, "plugins.lock.json")).text();
		const [backupName] = await backupDirectories(pluginsDirectory);
		const writeFailure = new Error("lockfile write failed");
		const stub = stubMethod(PluginLockfileStore.prototype, "write", async () => {
			// Occupy the backup destination, so restoring the swapped package there fails.
			await mkdir(join(pluginsDirectory, backupName ?? ""), { recursive: true });
			await write(join(pluginsDirectory, backupName ?? "", "placeholder.txt"), "occupied\n");
			throw writeFailure;
		});

		let caught: unknown;
		try {
			await installer.rollbackUpgrade("org.reelvault.rollback-restore-fails");
		} catch (error) {
			caught = error;
		} finally {
			stub.restore();
		}

		expect(caught).toBeInstanceOf(AggregateError);
		if (!(caught instanceof AggregateError)) throw new Error("expected the rollback failure to be an AggregateError");
		expect(caught.cause).toBe(writeFailure);
		expect(caught.errors).toHaveLength(2);
		expect(await file(join(pluginsDirectory, "plugins.lock.json")).text()).toBe(lockfileBefore);
		expect(await file(join(pluginsDirectory, "org.reelvault.rollback-restore-fails", "plugin.json")).json()).toMatchObject({
			version: "1.0.0",
		});
		expect(await failedDirectories(pluginsDirectory)).toHaveLength(1);
	});
});

describe("plugin installer: no rollback point", () => {
	test("reports no rollback point for a plugin that was never upgraded", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const installer = new PluginInstaller(join(root, "plugins"));
		await writePlugin(source, "org.reelvault.fresh");
		await installer.install(source);

		await expect(installer.rollbackUpgrade("org.reelvault.fresh")).resolves.toBeUndefined();
		await expect(installer.confirmUpgrade("org.reelvault.fresh")).resolves.toBe(false);
	});

	test("uninstall removes the rollback point together with the package", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		const installer = new PluginInstaller(pluginsDirectory);
		await writePlugin(source, "org.reelvault.gone");
		await installer.install(source);
		await writeVersion(source, "org.reelvault.gone", "2.0.0");
		await installer.install(source, { upgrade: true });

		await installer.uninstall("org.reelvault.gone");

		expect(await backupDirectories(pluginsDirectory)).toEqual([]);
	});

	test("uninstalling succeeds when the rollback point cannot be removed", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		const installer = new PluginInstaller(pluginsDirectory);
		await writePlugin(source, "org.reelvault.uninstall-cleanup");
		await installer.install(source);
		await writeVersion(source, "org.reelvault.uninstall-cleanup", "2.0.0");
		await installer.install(source, { upgrade: true });
		const [backupName] = await backupDirectories(pluginsDirectory);
		const backup = join(pluginsDirectory, backupName ?? "");
		await sealDirectory(backup);

		await expect(installer.uninstall("org.reelvault.uninstall-cleanup")).resolves.toMatchObject({ version: "2.0.0" });

		await expect(installer.list()).resolves.toEqual([]);
		expect(await backupDirectories(pluginsDirectory)).toHaveLength(1);
		await chmod(join(backup, "sealed"), 0o755);
	});
});

describe("plugin installer: abandoned staging", () => {
	test("reconciliation removes day-old unreferenced staging and keeps the referenced rollback point, fresh staging and the active package", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		const installer = new PluginInstaller(pluginsDirectory);
		await writePlugin(source, "org.reelvault.stale");
		await installer.install(source);
		await writeVersion(source, "org.reelvault.stale", "2.0.0");
		await installer.install(source, { upgrade: true });

		const referencedBackups = await backupDirectories(pluginsDirectory);
		expect(referencedBackups).toHaveLength(1);
		const referenced = join(pluginsDirectory, referencedBackups[0] ?? "");

		const abandonedInstall = join(pluginsDirectory, ".install-org.reelvault.stale-deadbeefdeadbeefdeadbeef00");
		await mkdir(abandonedInstall, { recursive: true });
		await write(join(abandonedInstall, "index.mjs"), "interrupted install copy\n");
		const orphanedUpgrade = join(pluginsDirectory, ".upgrade-org.reelvault.stale-cafef00dcafef00dcafef00d00");
		await mkdir(orphanedUpgrade, { recursive: true });
		await write(join(orphanedUpgrade, "index.mjs"), "orphaned rollback copy\n");
		const freshInstall = join(pluginsDirectory, ".install-org.reelvault.stale-freshfreshfreshfreshf00d");
		await mkdir(freshInstall, { recursive: true });
		await write(join(freshInstall, "index.mjs"), "live install copy\n");

		// Even the referenced rollback point is day-old here: only the lockfile reference saves it.
		const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
		await utimes(abandonedInstall, twoDaysAgo, twoDaysAgo);
		await utimes(orphanedUpgrade, twoDaysAgo, twoDaysAgo);
		await utimes(referenced, twoDaysAgo, twoDaysAgo);

		await installer.reconcileAbandonedStaging();

		expect(existsSync(abandonedInstall)).toBe(false);
		expect(existsSync(orphanedUpgrade)).toBe(false);
		expect(existsSync(referenced)).toBe(true);
		expect(existsSync(freshInstall)).toBe(true);
		expect(await file(join(pluginsDirectory, "org.reelvault.stale", "plugin.json")).json()).toMatchObject({ version: "2.0.0" });
		await expect(installer.checkIntegrity()).resolves.toEqual([]);
	});
});

describe("plugin installer: interrupted rollback and uninstall recovery", () => {
	test("reconciliation puts the failed build back when a rollback died before the swap and the rollback can be retried", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		const installer = new PluginInstaller(pluginsDirectory);
		await writePlugin(source, "org.reelvault.failed-rollback");
		await installer.install(source);
		await writeVersion(source, "org.reelvault.failed-rollback", "2.0.0");
		await installer.install(source, { upgrade: true });

		// A rollback that died between moving the failed build aside and swapping the previous package in.
		const failed = join(pluginsDirectory, ".failed-org.reelvault.failed-rollback-11111111-2222-3333-4444-555555555555");
		await rename(join(pluginsDirectory, "org.reelvault.failed-rollback"), failed);

		await installer.reconcileAbandonedStaging();

		expect(await file(join(pluginsDirectory, "org.reelvault.failed-rollback", "plugin.json")).json()).toMatchObject({ version: "2.0.0" });
		expect(await failedDirectories(pluginsDirectory)).toEqual([]);
		expect(await backupDirectories(pluginsDirectory)).toHaveLength(1);
		const restored = await installer.rollbackUpgrade("org.reelvault.failed-rollback");
		expect(restored).toMatchObject({ version: "1.0.0" });
		await expect(installer.checkIntegrity()).resolves.toEqual([]);
	});

	test("reconciliation completes a rollback whose swap reached disk before the stop", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		const installer = new PluginInstaller(pluginsDirectory);
		await writePlugin(source, "org.reelvault.died-rollback");
		await installer.install(source);
		await writeVersion(source, "org.reelvault.died-rollback", "2.0.0");
		await installer.install(source, { upgrade: true });
		await write(join(pluginsDirectory, "org.reelvault.died-rollback", "config.json"), JSON.stringify({ apiKey: "saved-after-upgrade" }));

		// A rollback that died after the swap but before its restored record was written.
		const [backupName] = await backupDirectories(pluginsDirectory);
		const failed = join(pluginsDirectory, ".failed-org.reelvault.died-rollback-11111111-2222-3333-4444-555555555555");
		await rename(join(pluginsDirectory, "org.reelvault.died-rollback"), failed);
		await rename(join(pluginsDirectory, backupName ?? ""), join(pluginsDirectory, "org.reelvault.died-rollback"));

		await installer.reconcileAbandonedStaging();

		expect(await file(join(pluginsDirectory, "org.reelvault.died-rollback", "plugin.json")).json()).toMatchObject({ version: "1.0.0" });
		expect(await file(join(pluginsDirectory, "org.reelvault.died-rollback", "config.json")).json()).toEqual({
			apiKey: "saved-after-upgrade",
		});
		expect(await failedDirectories(pluginsDirectory)).toEqual([]);
		expect(await backupDirectories(pluginsDirectory)).toEqual([]);
		const lockfile = await file(join(pluginsDirectory, "plugins.lock.json")).json();
		expect(lockfile.plugins["org.reelvault.died-rollback"]).toMatchObject({ version: "1.0.0" });
		expect(lockfile.plugins["org.reelvault.died-rollback"].previous).toBeUndefined();
		await expect(installer.checkIntegrity()).resolves.toEqual([]);
	});

	test("reconciliation puts back a package an uninstall moved aside before its record was dropped", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		const installer = new PluginInstaller(pluginsDirectory);
		await writePlugin(source, "org.reelvault.died-uninstall");
		await installer.install(source);

		// An uninstall that died after moving the package aside but before dropping its record.
		const staging = join(pluginsDirectory, ".uninstall-org.reelvault.died-uninstall-11111111-2222-3333-4444-555555555555");
		await rename(join(pluginsDirectory, "org.reelvault.died-uninstall"), staging);

		await installer.reconcileAbandonedStaging();

		expect(await file(join(pluginsDirectory, "org.reelvault.died-uninstall", "plugin.json")).json()).toMatchObject({ version: "1.0.0" });
		expect(await uninstallDirectories(pluginsDirectory)).toEqual([]);
		await expect(installer.checkIntegrity()).resolves.toEqual([]);
	});

	test("reconciliation sweeps the staging copy of an uninstall whose record was already dropped", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		const installer = new PluginInstaller(pluginsDirectory);
		await writePlugin(source, "org.reelvault.committed-uninstall");
		await installer.install(source);

		// An uninstall that died after dropping its record, with the staged copy left behind.
		const staging = join(pluginsDirectory, ".uninstall-org.reelvault.committed-uninstall-11111111-2222-3333-4444-555555555555");
		await rename(join(pluginsDirectory, "org.reelvault.committed-uninstall"), staging);
		const lockfilePath = join(pluginsDirectory, "plugins.lock.json");
		const lockfile = await file(lockfilePath).json();
		Reflect.deleteProperty(lockfile.plugins, "org.reelvault.committed-uninstall");
		await write(lockfilePath, `${JSON.stringify(lockfile, null, 2)}\n`);
		const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
		await utimes(staging, twoDaysAgo, twoDaysAgo);

		await installer.reconcileAbandonedStaging();

		expect(existsSync(staging)).toBe(false);
		expect(existsSync(join(pluginsDirectory, "org.reelvault.committed-uninstall"))).toBe(false);
		await expect(installer.list()).resolves.toEqual([]);
	});
});

describe("plugin installer: recovery choices after a stop", () => {
	test("reconciliation restores the newest set-aside copy when an older copy of the same plugin survives", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		const installer = new PluginInstaller(pluginsDirectory);
		await writePlugin(source, "org.reelvault.newest-uninstall");
		await installer.install(source);

		// An older set-aside copy of the same plugin: a different, older package.
		const older = join(pluginsDirectory, ".uninstall-org.reelvault.newest-uninstall-11111111-2222-3333-4444-555555555555");
		await writePlugin(older, "org.reelvault.newest-uninstall");
		await writeVersion(older, "org.reelvault.newest-uninstall", "0.9.0");
		await write(join(older, "index.mjs"), "export default { setup() { return 0; } };\n");
		const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
		await utimes(older, twoDaysAgo, twoDaysAgo);

		// The package the record describes, set aside by the uninstall that died last.
		const newer = join(pluginsDirectory, ".uninstall-org.reelvault.newest-uninstall-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
		await rename(join(pluginsDirectory, "org.reelvault.newest-uninstall"), newer);
		const anHourAgo = new Date(Date.now() - 60 * 60 * 1000);
		await utimes(newer, anHourAgo, anHourAgo);

		await installer.reconcileAbandonedStaging();

		expect(await file(join(pluginsDirectory, "org.reelvault.newest-uninstall", "plugin.json")).json()).toMatchObject({ version: "1.0.0" });
		await expect(installer.checkIntegrity()).resolves.toEqual([]);
	});

	test("reconciliation does not sweep the failed copy it still needs when the restored record cannot be written", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		const installer = new PluginInstaller(pluginsDirectory);
		await writePlugin(source, "org.reelvault.unwritten-rollback");
		await installer.install(source);
		await writeVersion(source, "org.reelvault.unwritten-rollback", "2.0.0");
		await installer.install(source, { upgrade: true });
		await write(
			join(pluginsDirectory, "org.reelvault.unwritten-rollback", "config.json"),
			JSON.stringify({ apiKey: "saved-after-upgrade" }),
		);

		// A rollback that died after the swap but before its restored record was written,
		// with the failed copy day-old enough for the sweep's age gate.
		const [backupName] = await backupDirectories(pluginsDirectory);
		const failed = join(pluginsDirectory, ".failed-org.reelvault.unwritten-rollback-11111111-2222-3333-4444-555555555555");
		await rename(join(pluginsDirectory, "org.reelvault.unwritten-rollback"), failed);
		await rename(join(pluginsDirectory, backupName ?? ""), join(pluginsDirectory, "org.reelvault.unwritten-rollback"));
		const lockfileBefore = await file(join(pluginsDirectory, "plugins.lock.json")).text();
		const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
		await utimes(failed, twoDaysAgo, twoDaysAgo);

		const writeFailure = new Error("lockfile write failed");
		const stub = stubMethod(PluginLockfileStore.prototype, "write", () => {
			throw writeFailure;
		});
		try {
			await installer.reconcileAbandonedStaging();
		} finally {
			stub.restore();
		}

		expect(existsSync(failed)).toBe(true);
		expect(await file(join(pluginsDirectory, "plugins.lock.json")).text()).toBe(lockfileBefore);
		expect(await file(join(pluginsDirectory, "org.reelvault.unwritten-rollback", "plugin.json")).json()).toMatchObject({
			version: "1.0.0",
		});

		await installer.reconcileAbandonedStaging();

		expect(await failedDirectories(pluginsDirectory)).toEqual([]);
		const lockfile = await file(join(pluginsDirectory, "plugins.lock.json")).json();
		expect(lockfile.plugins["org.reelvault.unwritten-rollback"]).toMatchObject({ version: "1.0.0" });
		expect(lockfile.plugins["org.reelvault.unwritten-rollback"].previous).toBeUndefined();
		await expect(installer.checkIntegrity()).resolves.toEqual([]);
	});
});

describe("plugin installer: cleanup failures after the lockfile commit", () => {
	test("confirming an upgrade succeeds when the rollback point cannot be removed", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		const installer = new PluginInstaller(pluginsDirectory);
		await writePlugin(source, "org.reelvault.confirm-cleanup");
		await installer.install(source);
		await writeVersion(source, "org.reelvault.confirm-cleanup", "2.0.0");
		await installer.install(source, { upgrade: true });
		const [backupName] = await backupDirectories(pluginsDirectory);
		const backup = join(pluginsDirectory, backupName ?? "");
		await sealDirectory(backup);

		await expect(installer.confirmUpgrade("org.reelvault.confirm-cleanup")).resolves.toBe(true);

		const lockfile = await file(join(pluginsDirectory, "plugins.lock.json")).json();
		expect(lockfile.plugins["org.reelvault.confirm-cleanup"]).toMatchObject({ version: "2.0.0" });
		expect(lockfile.plugins["org.reelvault.confirm-cleanup"].previous).toBeUndefined();
		// The unremovable copy stays for the startup reconciliation sweep.
		expect(await backupDirectories(pluginsDirectory)).toHaveLength(1);
		await expect(installer.checkIntegrity()).resolves.toEqual([]);
		await chmod(join(backup, "sealed"), 0o755);
	});

	test("upgrading a manually dropped package without a lockfile record succeeds when its replaced copy cannot be removed", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		await writePlugin(source, "org.reelvault.manual-cleanup");
		const manualDirectory = join(pluginsDirectory, "manual-name");
		await mkdir(manualDirectory, { recursive: true });
		await writePlugin(manualDirectory, "org.reelvault.manual-cleanup");
		await sealDirectory(manualDirectory);
		const installer = new PluginInstaller(pluginsDirectory);

		const installed = await installer.install(source, { upgrade: true });

		expect(installed.record.version).toBe("1.0.0");
		expect(installed.record.previous).toBeUndefined();
		expect(await file(join(manualDirectory, "plugin.json")).json()).toMatchObject({ version: "1.0.0" });
		expect(await backupDirectories(pluginsDirectory)).toHaveLength(1);
		const [backupName] = await backupDirectories(pluginsDirectory);
		await chmod(join(pluginsDirectory, backupName ?? "", "sealed"), 0o755);
		await expect(installer.checkIntegrity()).resolves.toEqual([]);
	});

	test("a second upgrade succeeds when the superseded rollback point cannot be removed", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		const installer = new PluginInstaller(pluginsDirectory);
		await writePlugin(source, "org.reelvault.second-upgrade");
		await installer.install(source);
		await writeVersion(source, "org.reelvault.second-upgrade", "2.0.0");
		await installer.install(source, { upgrade: true });
		const [firstBackupName] = await backupDirectories(pluginsDirectory);
		const firstBackup = join(pluginsDirectory, firstBackupName ?? "");
		await sealDirectory(firstBackup);
		await writeVersion(source, "org.reelvault.second-upgrade", "3.0.0");

		const installed = await installer.install(source, { upgrade: true });

		expect(installed.record).toMatchObject({ version: "3.0.0", previous: { version: "2.0.0" } });
		// The sealed first rollback point stays beside the new one for the startup sweep.
		expect(await backupDirectories(pluginsDirectory)).toHaveLength(2);
		await expect(installer.checkIntegrity()).resolves.toEqual([]);
		await chmod(join(firstBackup, "sealed"), 0o755);
	});

	test("installing a fresh copy succeeds when the retained config backup cannot be discarded", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		const installer = new PluginInstaller(pluginsDirectory);
		await writePlugin(source, "org.reelvault.fresh-cleanup");
		await installer.install(source);
		await write(join(pluginsDirectory, "org.reelvault.fresh-cleanup", "config.json"), '{"apiKey":"secret"}\n');
		await installer.uninstall("org.reelvault.fresh-cleanup");
		const configBackups = join(pluginsDirectory, ".config-backups");
		const retainedConfig = join(configBackups, "org.reelvault.fresh-cleanup.json");
		await chmod(configBackups, 0o555);

		try {
			await expect(installer.install(source)).resolves.toMatchObject({ record: { version: "1.0.0" } });
		} finally {
			await chmod(configBackups, 0o755);
		}

		expect(await file(join(pluginsDirectory, "org.reelvault.fresh-cleanup", "config.json")).json()).toEqual({ apiKey: "secret" });
		expect(await file(retainedConfig).exists()).toBeTrue();
	});
});

describe("plugin installer: restore failures keep the original failure as the cause", () => {
	test("a record write failure still attempts to restore the previous package when removing the new one fails", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		const installer = new PluginInstaller(pluginsDirectory);
		await writePlugin(source, "org.reelvault.commit-restore");
		await installer.install(source);
		await writeVersion(source, "org.reelvault.commit-restore", "2.0.0");
		await sealDirectory(source);
		const lockfileBefore = await file(join(pluginsDirectory, "plugins.lock.json")).text();
		const writeFailure = new Error("lockfile write failed");
		const stub = stubMethod(PluginLockfileStore.prototype, "writeRecord", () => {
			throw writeFailure;
		});

		let caught: unknown;
		try {
			await installer.install(source, { upgrade: true });
		} catch (error) {
			caught = error;
		} finally {
			await chmod(join(source, "sealed"), 0o755);
			stub.restore();
		}

		expect(caught).toBeInstanceOf(AggregateError);
		if (!(caught instanceof AggregateError)) throw new Error("expected both restore failures to be collected");
		expect(caught.cause).toBe(writeFailure);
		expect(caught.errors).toHaveLength(2);
		expect(await file(join(pluginsDirectory, "plugins.lock.json")).text()).toBe(lockfileBefore);
		// Removing the new package failed, so the previous package could not be renamed back
		// over it: it remains in the backup directory, still described by the lockfile record.
		expect(existsSync(join(pluginsDirectory, "org.reelvault.commit-restore", "sealed", "data.txt"))).toBeTrue();
		const [backupName] = await backupDirectories(pluginsDirectory);
		expect(await file(join(pluginsDirectory, backupName ?? "", "plugin.json")).json()).toMatchObject({ version: "1.0.0" });
		await chmod(join(pluginsDirectory, "org.reelvault.commit-restore", "sealed"), 0o755);
	});

	test("a failed uninstall restore rename still writes the restored lockfile record first", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		const installer = new PluginInstaller(pluginsDirectory);
		await writePlugin(source, "org.reelvault.uninstall-restore");
		await installer.install(source);
		await write(join(pluginsDirectory, "org.reelvault.uninstall-restore", "config.json"), '{"apiKey":"secret"}\n');
		// The config-backup path is a file, so backing up the mutable config fails while the
		// staged package is still intact.
		await write(join(pluginsDirectory, ".config-backups"), "not a directory\n");
		const lockfileBefore = await file(join(pluginsDirectory, "plugins.lock.json")).text();
		const originalWrite = PluginLockfileStore.prototype.write;
		let writeCalls = 0;
		const stub = stubMethod(PluginLockfileStore.prototype, "write", async (...args: Parameters<typeof originalWrite>) => {
			writeCalls++;
			if (writeCalls === 2) {
				// Occupy the package directory, so renaming the staged package back into it fails.
				await mkdir(join(pluginsDirectory, "org.reelvault.uninstall-restore"), { recursive: true });
				await write(join(pluginsDirectory, "org.reelvault.uninstall-restore", "placeholder.txt"), "occupied\n");
			}

			await originalWrite.call(new PluginLockfileStore(pluginsDirectory), args[0]);
		});

		let caught: unknown;
		try {
			await installer.uninstall("org.reelvault.uninstall-restore");
		} catch (error) {
			caught = error;
		} finally {
			stub.restore();
		}

		expect(caught).toBeInstanceOf(AggregateError);
		if (!(caught instanceof AggregateError)) throw new Error("expected the restore failure to keep the uninstall failure as its cause");
		expect(caught.cause).toBeInstanceOf(Error);
		expect(caught.errors).toHaveLength(1);
		// The record is back on disk, so startup recovery can return the staged package.
		expect(await file(join(pluginsDirectory, "plugins.lock.json")).text()).toBe(lockfileBefore);
		expect(await uninstallDirectories(pluginsDirectory)).toHaveLength(1);

		await removeTree(join(pluginsDirectory, "org.reelvault.uninstall-restore"));
		await installer.reconcileAbandonedStaging();
		expect(await file(join(pluginsDirectory, "org.reelvault.uninstall-restore", "plugin.json")).json()).toMatchObject({ version: "1.0.0" });
		expect(await file(join(pluginsDirectory, "org.reelvault.uninstall-restore", "config.json")).json()).toEqual({ apiKey: "secret" });
	});
});

describe("plugin installer: staged copy cleanup failure", () => {
	test("a staged copy that cannot be removed does not mask the failure that stopped the install", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		const installer = new PluginInstaller(pluginsDirectory);
		await writePlugin(source, "org.reelvault.install-cleanup");
		await installer.install(source);
		await write(join(pluginsDirectory, "org.reelvault.install-cleanup", "config.json"), '{"apiKey":"secret"}\n');
		await installer.uninstall("org.reelvault.install-cleanup");
		await sealDirectory(source);
		// The retained config backup becomes unreadable, so restoring it into the staged
		// copy fails after the copy (with its sealed subtree) is already staged.
		const retainedConfig = join(pluginsDirectory, ".config-backups", "org.reelvault.install-cleanup.json");
		await chmod(retainedConfig, 0o000);

		let caught: unknown;
		try {
			await installer.install(source);
		} catch (error) {
			caught = error;
		}
		const [stagingName] = await Array.fromAsync(new Bun.Glob(".install-*").scan({ cwd: pluginsDirectory, dot: true, onlyFiles: false }));
		if (stagingName !== undefined) await chmod(join(pluginsDirectory, stagingName, "sealed"), 0o755);
		await chmod(retainedConfig, 0o644);
		await chmod(join(source, "sealed"), 0o755);

		expect(caught).toBeInstanceOf(AggregateError);
		if (!(caught instanceof AggregateError)) throw new Error("expected the cleanup failure to keep the install failure as its cause");
		expect(caught.cause).toBeInstanceOf(Error);
		expect(caught.errors).toHaveLength(1);
		expect(existsSync(join(pluginsDirectory, stagingName ?? "", "sealed", "data.txt"))).toBeTrue();
	});
});

describe("plugin installer: rollback after a lockfile directory sync failure", () => {
	test("a rollback whose lockfile directory sync fails after the rename keeps the restored package", async () => {
		const root = await createRoot();
		const source = join(root, "source");
		const pluginsDirectory = join(root, "plugins");
		const installer = new PluginInstaller(pluginsDirectory);
		await writePlugin(source, "org.reelvault.rollback-sync");
		await installer.install(source);
		await writeVersion(source, "org.reelvault.rollback-sync", "2.0.0");
		await installer.install(source, { upgrade: true });
		await write(join(pluginsDirectory, "org.reelvault.rollback-sync", "config.json"), JSON.stringify({ apiKey: "saved-after-upgrade" }));

		const probe = await open(join(pluginsDirectory, "sync-probe"), "w");
		const handlePrototype: Awaited<ReturnType<typeof open>> = Object.getPrototypeOf(probe);
		await probe.close();
		const directorySyncFailure = Object.assign(new Error("EIO: input/output error"), { code: "EIO" });
		let syncs = 0;
		// A durable write syncs the temp file first and the containing directory after the
		// rename: failing the directory sync means the restored record has already landed.
		const syncSpy = spyOn(handlePrototype, "sync").mockImplementation(() => {
			syncs++;
			if (syncs === 2) return Promise.reject(directorySyncFailure);

			return Promise.resolve();
		});

		let restored: Awaited<ReturnType<PluginInstaller["rollbackUpgrade"]>>;
		try {
			restored = await installer.rollbackUpgrade("org.reelvault.rollback-sync");
		} finally {
			syncSpy.mockRestore();
		}

		expect(restored).toMatchObject({ version: "1.0.0" });
		expect(await file(join(pluginsDirectory, "org.reelvault.rollback-sync", "plugin.json")).json()).toMatchObject({ version: "1.0.0" });
		expect(await file(join(pluginsDirectory, "org.reelvault.rollback-sync", "config.json")).json()).toEqual({
			apiKey: "saved-after-upgrade",
		});
		const lockfile = await file(join(pluginsDirectory, "plugins.lock.json")).json();
		expect(lockfile.plugins["org.reelvault.rollback-sync"]).toMatchObject({ version: "1.0.0" });
		expect(lockfile.plugins["org.reelvault.rollback-sync"].previous).toBeUndefined();
		await expect(installer.checkIntegrity()).resolves.toEqual([]);
	});
});

async function writeVersion(directory: string, id: string, version: string): Promise<void> {
	await write(
		join(directory, "plugin.json"),
		JSON.stringify({ id, name: id, version, entry: "./index.mjs", capabilities: ["eventHandler"] }),
	);
}

async function backupDirectories(pluginsDirectory: string): Promise<string[]> {
	return await Array.fromAsync(new Bun.Glob(".upgrade-*").scan({ cwd: pluginsDirectory, dot: true, onlyFiles: false }));
}

async function failedDirectories(pluginsDirectory: string): Promise<string[]> {
	return await Array.fromAsync(new Bun.Glob(".failed-*").scan({ cwd: pluginsDirectory, dot: true, onlyFiles: false }));
}

async function uninstallDirectories(pluginsDirectory: string): Promise<string[]> {
	return await Array.fromAsync(new Bun.Glob(".uninstall-*").scan({ cwd: pluginsDirectory, dot: true, onlyFiles: false }));
}
