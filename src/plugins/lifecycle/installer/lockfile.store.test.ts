import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { utimesSync } from "node:fs";
import { mkdtemp, open, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTree } from "@/utils/filesystem/directory.utils";

import { type InstalledPluginRecord, PluginLockfileStore } from "./lockfile.store";

const temporaryDirectories: string[] = [];

/**
 * Makes the `failingSync`-th `FileHandle.sync` in this directory throw `failure`. A durable
 * write syncs its temp file first and the containing directory second, so the count selects
 * whether the failure lands before or after the rename. The probe handle only lends its
 * prototype; FileHandle instances share it.
 */
async function failSyncNumber(directory: string, failingSync: number, failure: Error) {
	const probe = await open(join(directory, "sync-probe"), "w");
	const handlePrototype: Awaited<ReturnType<typeof open>> = Object.getPrototypeOf(probe);
	await probe.close();
	let syncs = 0;

	return spyOn(handlePrototype, "sync").mockImplementation(() => {
		syncs++;
		if (syncs === failingSync) return Promise.reject(failure);

		return Promise.resolve();
	});
}

function createRecord(directory: string): InstalledPluginRecord {
	return {
		directory,
		integrity: "sha256-abc",
		installedAt: "2026-09-20T00:00:00.000Z",
		source: "fixture",
		version: "1.0.0",
	};
}

function lockfileWithPrevious(backupDirectory: string): string {
	return JSON.stringify({
		version: 1,
		plugins: {
			"org.reelvault.a": {
				...createRecord("org.reelvault.a"),
				previous: {
					backupDirectory,
					integrity: "sha256-old",
					installedAt: "2026-08-20T00:00:00.000Z",
					source: "fixture",
					version: "0.9.0",
				},
			},
		},
	});
}

describe("PluginLockfileStore", () => {
	let pluginsDirectory: string;
	let store: PluginLockfileStore;

	beforeEach(async () => {
		pluginsDirectory = await mkdtemp(join(tmpdir(), "reelvault-lockfile-"));
		temporaryDirectories.push(pluginsDirectory);
		store = new PluginLockfileStore(pluginsDirectory);
	});

	afterEach(async () => {
		await Promise.all(temporaryDirectories.splice(0).map(async (directory) => await removeTree(directory)));
	});

	test("reading a missing lockfile yields an empty registry", async () => {
		await expect(store.read()).resolves.toEqual({ version: 1, plugins: {} });
	});

	test("write and read round-trip records and leave no temp file behind", async () => {
		await store.write({ version: 1, plugins: { "org.reelvault.a": createRecord("org.reelvault.a") } });

		await expect(store.read()).resolves.toEqual({
			version: 1,
			plugins: { "org.reelvault.a": createRecord("org.reelvault.a") },
		});
		const leftovers = await Array.fromAsync(new Bun.Glob("*.tmp*").scan({ cwd: pluginsDirectory }));
		expect(leftovers).toEqual([]);
	});

	test("re-reads a lockfile rewritten with the same size and mtime", async () => {
		const lockfilePath = join(pluginsDirectory, "plugins.lock.json");
		const contents = (version: string) =>
			JSON.stringify({ version: 1, plugins: { "org.reelvault.a": { ...createRecord("org.reelvault.a"), version } } });
		// A whole-second mtime survives the rewrite exactly, so only the inode/ctime distinguish the files.
		const fixedMtime = new Date("2026-01-01T00:00:00.000Z");
		await writeFile(lockfilePath, contents("1.0.0"));
		utimesSync(lockfilePath, fixedMtime, fixedMtime);
		expect((await store.read()).plugins["org.reelvault.a"]?.version).toBe("1.0.0");

		await writeFile(lockfilePath, contents("2.0.0"));
		utimesSync(lockfilePath, fixedMtime, fixedMtime);

		expect((await store.read()).plugins["org.reelvault.a"]?.version).toBe("2.0.0");
	});

	test("a caller mutating the lockfile it read leaves the registry the next read returns unchanged", async () => {
		await store.write({ version: 1, plugins: { "org.reelvault.a": createRecord("org.reelvault.a") } });
		const read = await store.read();
		const record = read.plugins["org.reelvault.a"];
		if (!record) throw new Error("fixture record missing");
		record.version = "9.9.9";
		Reflect.deleteProperty(read.plugins, "org.reelvault.a");

		await expect(store.read()).resolves.toEqual({ version: 1, plugins: { "org.reelvault.a": createRecord("org.reelvault.a") } });
	});

	test("writeRecord refuses to replace an installed plugin unless replace is set", async () => {
		await store.writeRecord("org.reelvault.a", createRecord("org.reelvault.a"), { replace: false });

		await expect(store.writeRecord("org.reelvault.a", createRecord("org.reelvault.a"), { replace: false })).rejects.toMatchObject({
			category: "validation",
			code: "plugin.already_installed",
		});

		const upgraded = { ...createRecord("org.reelvault.a"), version: "2.0.0" };
		await store.writeRecord("org.reelvault.a", upgraded, { replace: true });
		await expect(store.read()).resolves.toMatchObject({ plugins: { "org.reelvault.a": { version: "2.0.0" } } });
	});

	test("rejects a corrupt lockfile instead of starting fresh", async () => {
		await writeFile(join(pluginsDirectory, "plugins.lock.json"), '{"version":1,"plugins":"nope"}');

		await expect(store.read()).rejects.toMatchObject({ category: "validation", code: "plugin.lockfile_invalid" });
	});

	test("resolveInstalledDirectory rejects unsafe directory entries but allows a manual directory name", () => {
		expect(() => store.resolveInstalledDirectory("../escape", createRecord("org.reelvault.a"))).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.lockfile_entry_unsafe" }),
		);
		expect(() => store.resolveInstalledDirectory("nested/path", createRecord("nested/path"))).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.lockfile_entry_unsafe" }),
		);
		expect(() => store.resolveInstalledDirectory("org.reelvault.a", createRecord("../escape"))).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.lockfile_entry_unsafe" }),
		);
		expect(() => store.resolveInstalledDirectory("org.reelvault.a", createRecord(".."))).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.directory_escape" }),
		);

		// A manually dropped package may live in a directory named differently from
		// the plugin id — that is valid as long as it stays a plain basename.
		expect(store.resolveInstalledDirectory("org.reelvault.a", createRecord("manual-name"))).toBe(join(pluginsDirectory, "manual-name"));
	});

	test("resolveInstalledDirectory returns the absolute package path for a valid record", () => {
		expect(store.resolveInstalledDirectory("org.reelvault.a", createRecord("org.reelvault.a"))).toBe(
			join(pluginsDirectory, "org.reelvault.a"),
		);
	});
});

describe("PluginLockfileStore: previous backup directory", () => {
	let pluginsDirectory: string;
	let store: PluginLockfileStore;

	beforeEach(async () => {
		pluginsDirectory = await mkdtemp(join(tmpdir(), "reelvault-lockfile-"));
		temporaryDirectories.push(pluginsDirectory);
		store = new PluginLockfileStore(pluginsDirectory);
	});

	test("reading a lockfile whose previous backupDirectory escapes the plugins directory is refused", async () => {
		for (const backupDirectory of ["../outside", "nested/path", "/outside", "..", "."]) {
			await writeFile(join(pluginsDirectory, "plugins.lock.json"), lockfileWithPrevious(backupDirectory));

			await expect(new PluginLockfileStore(pluginsDirectory).read()).rejects.toMatchObject({
				category: "validation",
				code: "plugin.lockfile_invalid",
			});
		}
	});

	test("reading a lockfile with a plain-basename previous backupDirectory keeps the rollback point", async () => {
		await writeFile(join(pluginsDirectory, "plugins.lock.json"), lockfileWithPrevious(".upgrade-org.reelvault.a-backup"));

		const lockfile = await store.read();

		expect(lockfile.plugins["org.reelvault.a"]?.previous?.backupDirectory).toBe(".upgrade-org.reelvault.a-backup");
		expect(lockfile.plugins["org.reelvault.a"]?.previous?.version).toBe("0.9.0");
	});

	test("resolveBackupDirectory confines a rollback point to the plugins directory", () => {
		expect(store.resolveBackupDirectory("org.reelvault.a", ".upgrade-org.reelvault.a-backup")).toBe(
			join(pluginsDirectory, ".upgrade-org.reelvault.a-backup"),
		);
		expect(() => store.resolveBackupDirectory("org.reelvault.a", "../outside")).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.lockfile_entry_unsafe" }),
		);
		expect(() => store.resolveBackupDirectory("org.reelvault.a", "..")).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.lockfile_entry_unsafe" }),
		);
	});
});

describe("PluginLockfileStore: durable write sync failures", () => {
	let pluginsDirectory: string;
	let store: PluginLockfileStore;

	beforeEach(async () => {
		pluginsDirectory = await mkdtemp(join(tmpdir(), "reelvault-lockfile-"));
		temporaryDirectories.push(pluginsDirectory);
		store = new PluginLockfileStore(pluginsDirectory);
	});

	test("a directory sync failure after the rename still lands the lockfile write", async () => {
		const directorySyncFailure = Object.assign(new Error("EIO: input/output error"), { code: "EIO" });
		// A durable write syncs the temp file first and its containing directory after the
		// rename: failing the second sync (the directory) must not fail a write that landed.
		const syncSpy = await failSyncNumber(pluginsDirectory, 2, directorySyncFailure);

		try {
			await store.write({ version: 1, plugins: { "org.reelvault.a": createRecord("org.reelvault.a") } });
		} finally {
			syncSpy.mockRestore();
		}

		await expect(store.read()).resolves.toEqual({
			version: 1,
			plugins: { "org.reelvault.a": createRecord("org.reelvault.a") },
		});
	});

	test("a temp sync failure before the rename still rejects the lockfile write and keeps the old content", async () => {
		await store.write({ version: 1, plugins: { "org.reelvault.a": createRecord("org.reelvault.a") } });
		const tempSyncFailure = Object.assign(new Error("EIO: input/output error"), { code: "EIO" });
		// Failing the first sync (the temp file, before the rename) means nothing landed.
		const syncSpy = await failSyncNumber(pluginsDirectory, 1, tempSyncFailure);

		try {
			await expect(
				store.write({ version: 1, plugins: { "org.reelvault.a": { ...createRecord("org.reelvault.a"), version: "2.0.0" } } }),
			).rejects.toBe(tempSyncFailure);
		} finally {
			syncSpy.mockRestore();
		}

		await expect(store.read()).resolves.toMatchObject({ plugins: { "org.reelvault.a": { version: "1.0.0" } } });
	});
});
