import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { file } from "bun";
import { createHash } from "@/utils/crypto/crypto.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { getFileStats } from "@/utils/filesystem/file.utils";

/** Admin-owned runtime state at the package root — mutable, so excluded from the hash. */
export const MUTABLE_CONFIG_FILENAME = "config.json";

type IntegrityAction =
	| { kind: "directory"; path: string; relativePath: string }
	| { kind: "file"; path: string; relativePath: string }
	| { kind: "unsupported"; path: string };

interface CollectOptions {
	/** Reject symbolic links during the walk instead of reporting them as unsupported entries. */
	checkSymbolicLinks: boolean;
	/** Inside the excluded root config directory: only symbolic links are checked, nothing is hashed. */
	checkOnly: boolean;
}

export async function calculateDirectoryIntegrity(directory: string): Promise<string> {
	const hash = createHash("sha256");
	// awaits: sequential — the entries are collected before any file is streamed, so the order stays deterministic
	await updateIntegrityHash(hash, await collectIntegrityActions(directory, directory, { checkSymbolicLinks: false, checkOnly: false }, []));

	return `sha256-${hash.digest("base64")}`;
}

/**
 * Verifies a package directory and hashes it in one tree walk: the root must
 * be an existing directory and a symbolic link anywhere (including inside the
 * excluded root config) rejects the package before any entry is hashed, so a
 * symlink error always precedes an unsupported-entry or read error. The hash
 * itself is the same byte stream `calculateDirectoryIntegrity` produces.
 */
export async function calculateDirectoryIntegrityWithSymlinkCheck(directory: string): Promise<string> {
	const source = await getFileStats(directory);
	if (!source?.isDirectory())
		throw new DomainError("validation", `Plugin source directory does not exist: ${directory}`, { code: "plugin.source_missing" });

	const hash = createHash("sha256");
	// awaits: sequential — the walk completes (and rejects symlinks) before files are streamed into the hash
	await updateIntegrityHash(hash, await collectIntegrityActions(directory, directory, { checkSymbolicLinks: true, checkOnly: false }, []));

	return `sha256-${hash.digest("base64")}`;
}

/**
 * Lists every entry of the directory tree in hash order — entries sorted by
 * name, depth-first — without reading any file content. Unsupported entries
 * are recorded in place and reported by the replay, so a symbolic link found
 * later in the walk still rejects the package first.
 */
async function collectIntegrityActions(
	root: string,
	directory: string,
	options: CollectOptions,
	actions: IntegrityAction[],
): Promise<IntegrityAction[]> {
	const entries = await readdir(directory, { withFileTypes: true });
	for (const entry of entries.toSorted((left, right) => left.name.localeCompare(right.name))) {
		await collectEntryAction(root, directory, entry, options, actions);
	}

	return actions;
}

/** Records one entry (and, for a directory, its subtree) in hash order. */
async function collectEntryAction(
	root: string,
	directory: string,
	entry: Dirent,
	options: CollectOptions,
	actions: IntegrityAction[],
): Promise<void> {
	const path = join(directory, entry.name);
	if (entry.isSymbolicLink()) {
		if (options.checkSymbolicLinks) throw symbolicLinkError(path);
		if (!options.checkOnly) actions.push({ kind: "unsupported", path });
		return;
	}

	// The Dirent type can be unknown on some filesystems; fall back to
	// lstat there, as the standalone symlink walk did.
	const unknownDirectory = await isUnknownDirectory(entry, path, options.checkSymbolicLinks);
	if (options.checkOnly) {
		if (entry.isDirectory() || unknownDirectory) await collectIntegrityActions(root, path, options, actions);
		return;
	}

	if (directory === root && entry.name === MUTABLE_CONFIG_FILENAME) {
		// Excluded from the hash, but a symlink check still walks inside it.
		if (options.checkSymbolicLinks && (entry.isDirectory() || unknownDirectory))
			await collectIntegrityActions(root, path, { checkSymbolicLinks: true, checkOnly: true }, actions);
		return;
	}

	if (entry.isDirectory()) {
		actions.push({ kind: "directory", path, relativePath: relativePathOf(root, path) });
		await collectIntegrityActions(root, path, options, actions);
		return;
	}

	if (entry.isFile()) {
		actions.push({ kind: "file", path, relativePath: relativePathOf(root, path) });
		return;
	}

	actions.push({ kind: "unsupported", path });
}

/** True when a Dirent without a known type is a directory under lstat; throws the symlink error for a link. */
async function isUnknownDirectory(
	entry: { isDirectory(): boolean; isFile(): boolean },
	path: string,
	checkSymbolicLinks: boolean,
): Promise<boolean> {
	if (!checkSymbolicLinks || entry.isFile() || entry.isDirectory()) return false;

	const metadata = await lstat(path);
	if (metadata.isSymbolicLink()) throw symbolicLinkError(path);

	return metadata.isDirectory();
}

/**
 * Applies the collected actions to `hash` in order: a marker before each
 * entry, then the file bytes streamed in chunks so large plugin assets are
 * never read into memory whole.
 */
async function updateIntegrityHash(hash: ReturnType<typeof createHash>, actions: IntegrityAction[]): Promise<void> {
	for (const action of actions) {
		switch (action.kind) {
			case "directory":
				hash.update(`directory:${action.relativePath}\0`);
				break;
			case "unsupported":
				throw unsupportedEntryError(action.path);
			case "file":
				hash.update(`file:${action.relativePath}\0`);
				await updateHashWithFile(hash, action.path);
				break;
		}
	}
}

async function updateHashWithFile(hash: ReturnType<typeof createHash>, path: string): Promise<void> {
	for await (const chunk of file(path).stream()) {
		hash.update(chunk);
	}
}

function relativePathOf(root: string, path: string): string {
	return path.slice(root.length + 1).replaceAll("\\", "/");
}

function symbolicLinkError(path: string): DomainError {
	return new DomainError("validation", `Plugin package must not contain symbolic links: ${path}`, {
		code: "plugin.package_symlink_invalid",
		params: { path },
	});
}

function unsupportedEntryError(path: string): DomainError {
	return new DomainError("validation", `Plugin package contains an unsupported filesystem entry: ${path}`, {
		code: "plugin.package_entry_unsupported",
		params: { path },
	});
}
