import { chmod, copyFile, link, mkdir, readdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { getFileStats } from "@/utils/filesystem/file.utils";

/**
 * Bun's ESM loader caches modules by resolved path (query strings are ignored)
 * and does not run `Bun.plugin` hooks for the runtime ESM loader. A plain
 * `import(entry)` therefore reuses the previous build after an in-place plugin
 * upgrade — `reload` re-ran `setup()` but against the OLD module instance.
 *
 * Materialising the plugin directory into a unique, hard-linked mirror gives
 * every load a fresh module graph (relatives included), so an updated build
 * actually executes. Hard links make the mirror metadata-only; `copyFile` is
 * the cross-filesystem fallback.
 */
const RUNTIME_DIRECTORY_NAME = ".runtime";
const SKIPPED_DIRECTORY_NAMES = new Set([".git"]);
/** Admin-owned runtime config (may hold secrets) is read by the host from the package dir, never imported from the mirror. */
const ROOT_CONFIG_FILENAME = "config.json";

interface MirrorPlan {
	directories: string[];
	files: Array<{ from: string; to: string }>;
}

export function pluginRuntimeRoot(pluginsDirectory: string): string {
	return join(pluginsDirectory, RUNTIME_DIRECTORY_NAME);
}

/** Wipes every materialised runtime. Called on boot before the first load. */
export async function clearPluginRuntimes(runtimeRoot: string): Promise<void> {
	await removeTree(runtimeRoot);
}

/** Creates a unique path that imports a fresh module graph for `pluginDir`. */
export async function materializePluginRuntime(pluginDir: string, runtimeRoot: string): Promise<string> {
	const runtimeDir = join(runtimeRoot, crypto.randomUUID());
	const plan: MirrorPlan = { directories: [], files: [] };
	await collectMirrorPlan(pluginDir, runtimeDir, pluginDir, new Set(), plan);

	// Two phases so the (potentially thousands of) filesystem mutations run
	// bounded-parallel instead of one await per file.
	const concurrency = serverConfig.plugins.lifecycle.loadConcurrency;

	// awaits: sequential — the directories exist before the files are linked into them
	await mapConcurrent(plan.directories, concurrency, (directory) => mkdir(directory, { recursive: true }));
	await mapConcurrent(plan.files, concurrency, ({ from, to }) => linkOrCopy(from, to));

	return runtimeDir;
}

/** Removes a single materialised runtime (the source directory is untouched). */
export async function removePluginRuntime(runtimeDir: string | undefined): Promise<void> {
	if (!runtimeDir) return;

	await removeTree(runtimeDir);
}

async function collectMirrorPlan(
	source: string,
	destination: string,
	rootDirectory: string,
	visitedRealPaths: Set<string>,
	plan: MirrorPlan,
): Promise<void> {
	plan.directories.push(destination);
	const entries = await readdir(source, { withFileTypes: true });

	for (const entry of entries) {
		if (SKIPPED_DIRECTORY_NAMES.has(entry.name)) continue;
		if (source === rootDirectory && entry.name === ROOT_CONFIG_FILENAME) continue;

		const from = join(source, entry.name);
		const to = join(destination, entry.name);

		if (entry.isDirectory()) {
			await collectMirrorPlan(from, to, rootDirectory, visitedRealPaths, plan);
			continue;
		}

		if (entry.isFile()) {
			plan.files.push({ from, to });
			continue;
		}

		if (!entry.isSymbolicLink()) continue;

		// Dereference symlinks (legacy/dev installs) with a cycle guard; the
		// installer rejects symlinked packages, so this is a convenience only.
		const real = await realpath(from).catch(() => null);
		if (!real || visitedRealPaths.has(real)) continue;

		const info = await getFileStats(real);
		if (info?.isDirectory()) {
			visitedRealPaths.add(real);
			await collectMirrorPlan(real, to, rootDirectory, visitedRealPaths, plan);
			continue;
		}

		if (info?.isFile()) plan.files.push({ from: real, to });
	}
}

async function linkOrCopy(from: string, to: string): Promise<void> {
	try {
		await link(from, to);
	} catch {
		// awaits: sequential — the copy exists before its mode is restored
		await copyFile(from, to);
		// copyFile creates the destination with the default mode; keep the source's owner-only bits.
		const info = await stat(from);
		await chmod(to, info.mode);
	}
}
