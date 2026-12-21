import { resolve } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import type { LibraryPathPolicies } from "@/repositories/libraries/reads.reader";
import { isSubpath } from "@/utils/filesystem/path.utils";

const PATTERN_SEPARATOR = /[\n,]/;

interface ResolvedPolicyEntry {
	entry: LibraryPathPolicies;
	root: string;
}

/**
 * Resolved roots keyed on the entries array identity: a fresh load is a new
 * array and re-resolves, while the same array (the threaded/cached production
 * shape) reuses its roots across picks. Callers must not mutate an entries
 * array they hand to a pick; loads return a new array per load.
 */
const resolvedRootsByEntries = new WeakMap<readonly LibraryPathPolicies[], ResolvedPolicyEntry[]>();

function resolvedPolicyEntries(entries: readonly LibraryPathPolicies[]): ResolvedPolicyEntry[] {
	let resolved = resolvedRootsByEntries.get(entries);
	if (!resolved) {
		resolved = entries.map((entry) => ({ entry, root: resolve(entry.path) }));
		resolvedRootsByEntries.set(entries, resolved);
	}

	return resolved;
}

/** Longest configured library path wins, then its library, then the fallback. */
function pickPathPolicy<T>(
	entries: readonly LibraryPathPolicies[],
	filePath: string,
	fallback: T,
	pathValue: (entry: LibraryPathPolicies) => T | null | undefined,
	libraryValue: (entry: LibraryPathPolicies) => T | null | undefined,
): T {
	const target = resolve(filePath);
	let bestLength = -1;
	let best: T | null | undefined;
	let libraryOverride: T | null | undefined;
	for (const { entry, root } of resolvedPolicyEntries(entries)) {
		if (root.length <= bestLength || (target !== root && !isSubpath(target, root))) continue;
		bestLength = root.length;
		best = pathValue(entry);
		libraryOverride = libraryValue(entry);
	}

	return best ?? libraryOverride ?? fallback;
}

/**
 * Longest configured library path wins, then its library, then the server
 * default. `null` at either override level means "inherit".
 */
export async function resolvePathPolicy<T>(
	filePath: string,
	fallback: T,
	pathValue: (entry: LibraryPathPolicies) => T | null | undefined,
	libraryValue: (entry: LibraryPathPolicies) => T | null | undefined,
): Promise<T> {
	let entries: LibraryPathPolicies[];
	try {
		entries = await librariesRepository.findActiveLibraryPaths();
	} catch {
		// Policy lookup is best-effort: a temporarily unavailable settings table
		// must not stop a scan or an import. The server default applies.
		return fallback;
	}

	return pickPathPolicy(entries, filePath, fallback, pathValue, libraryValue);
}

/**
 * The active library-path entries, loaded once for a caller that resolves
 * policies for many paths. A failed load reads as no entries, so every path
 * picks its fallback — the same outcome as a failed per-path lookup.
 */
export async function loadPathPolicyEntries(): Promise<LibraryPathPolicies[]> {
	try {
		return await librariesRepository.findActiveLibraryPaths();
	} catch {
		return [];
	}
}

/** Downloads policy for one path against entries loaded once; the server toggle stays live. */
export function downloadsPolicyForPath(entries: readonly LibraryPathPolicies[], filePath: string): "enabled" | "disabled" {
	const policy = pickPathPolicy<DownloadsPolicy>(
		entries,
		filePath,
		serverDownloadsPolicy(),
		(entry) => entry.downloadsPolicy,
		(entry) => entry.libraryDownloadsPolicy,
	);

	return policy === "inherit" ? serverDownloadsPolicy() : policy;
}

/** The enabled check for a bulk operation, over one load of the library-path entries. */
export function createDownloadsEnabledForPath(entries: readonly LibraryPathPolicies[]): (filePath: string) => boolean {
	return (filePath) => downloadsPolicyForPath(entries, filePath) === "enabled";
}

/** The bulk enabled check over one load, or undefined when the batch has no file to check. */
export async function loadDownloadsEnabledForPath(hasFiles: boolean): Promise<((filePath: string) => boolean) | undefined> {
	if (!hasFiles) return undefined;

	return createDownloadsEnabledForPath(await loadPathPolicyEntries());
}

type DownloadsPolicy = "inherit" | "enabled" | "disabled";
type MetadataRefreshPolicy = "inherit" | "auto" | "manual" | "never";
type RecognitionStrategy = "inherit" | "auto" | "movies_first" | "series_first" | "name_only";
type ArtworkPolicy = "inherit" | "download" | "local_only" | "none";

/** Read live on every call: the server toggle is a runtime setting, so an import-time snapshot would freeze it. */
function serverDownloadsPolicy(): "enabled" | "disabled" {
	return serverConfig.downloads.enabled ? "enabled" : "disabled";
}

export async function resolveDownloadsPolicy(filePath: string): Promise<"enabled" | "disabled"> {
	const policy = await resolvePathPolicy<DownloadsPolicy>(
		filePath,
		serverDownloadsPolicy(),
		(entry) => entry.downloadsPolicy,
		(entry) => entry.libraryDownloadsPolicy,
	);

	return policy === "inherit" ? serverDownloadsPolicy() : policy;
}

export async function resolveMetadataRefreshPolicy(filePath: string): Promise<"auto" | "manual" | "never"> {
	const policy = await resolvePathPolicy<MetadataRefreshPolicy>(
		filePath,
		"auto",
		(entry) => entry.metadataRefreshPolicy,
		(entry) => entry.libraryMetadataRefreshPolicy,
	);

	return policy === "inherit" ? "auto" : policy;
}

/** Recognition strategy for one path against entries loaded once; a loaded-once failure reads as the auto fallback. */
export function recognitionStrategyForPath(
	entries: readonly LibraryPathPolicies[],
	filePath: string,
): "auto" | "movies_first" | "series_first" | "name_only" {
	const policy = pickPathPolicy<RecognitionStrategy>(
		entries,
		filePath,
		"auto",
		(entry) => entry.recognitionStrategy,
		(entry) => entry.libraryRecognitionStrategy,
	);

	return policy === "inherit" ? "auto" : policy;
}

export async function resolveRecognitionStrategy(filePath: string): Promise<"auto" | "movies_first" | "series_first" | "name_only"> {
	return recognitionStrategyForPath(await loadPathPolicyEntries(), filePath);
}

/** Artwork policy for one path against entries loaded once; a loaded-once failure reads as the download fallback. */
export function artworkPolicyForPath(entries: readonly LibraryPathPolicies[], filePath: string): "download" | "local_only" | "none" {
	const policy = pickPathPolicy<ArtworkPolicy>(
		entries,
		filePath,
		"download",
		(entry) => entry.artworkPolicy,
		(entry) => entry.libraryArtworkPolicy,
	);

	return policy === "inherit" ? "download" : policy;
}

export async function resolveArtworkPolicy(filePath: string): Promise<"download" | "local_only" | "none"> {
	return artworkPolicyForPath(await loadPathPolicyEntries(), filePath);
}

/** Scan ignore patterns for one path against entries loaded once; a loaded-once failure reads as the server patterns. */
export function scanIgnorePatternsForPath(entries: readonly LibraryPathPolicies[], filePath: string): string[] {
	const patterns = pickPathPolicy<string | null>(
		entries,
		filePath,
		serverConfig.media.ignorePatterns.join("\n"),
		(entry) => entry.scanIgnorePatterns,
		(entry) => entry.libraryScanIgnorePatterns,
	);
	if (!patterns) return [];

	return patterns
		.split(PATTERN_SEPARATOR)
		.map((pattern) => pattern.trim())
		.filter((pattern) => pattern.length > 0);
}

/** Scan max depth for one path against entries loaded once; a loaded-once failure reads as the default depth. */
export function scanMaxDepthForPath(entries: readonly LibraryPathPolicies[], filePath: string): number {
	return pickPathPolicy(
		entries,
		filePath,
		10,
		(entry) => entry.scanMaxDepth,
		(entry) => entry.libraryScanMaxDepth,
	);
}

/** NFO lookup depth for one path against entries loaded once; a loaded-once failure reads as the default depth. */
export function nfoLookupDepthForPath(entries: readonly LibraryPathPolicies[], filePath: string): number {
	return pickPathPolicy(
		entries,
		filePath,
		3,
		(entry) => entry.nfoLookupDepth,
		(entry) => entry.libraryNfoLookupDepth,
	);
}

/** NFO case-insensitive matching for one path against entries loaded once; a loaded-once failure reads as the platform default. */
export function nfoCaseInsensitiveForPath(entries: readonly LibraryPathPolicies[], filePath: string): boolean {
	return pickPathPolicy(
		entries,
		filePath,
		process.platform === "win32" || process.platform === "darwin",
		(entry) => entry.nfoCaseInsensitive,
		(entry) => entry.libraryNfoCaseInsensitive,
	);
}

export async function resolveNfoLookupDepth(filePath: string): Promise<number> {
	return nfoLookupDepthForPath(await loadPathPolicyEntries(), filePath);
}

export async function resolveNfoCaseInsensitive(filePath: string): Promise<boolean> {
	return nfoCaseInsensitiveForPath(await loadPathPolicyEntries(), filePath);
}
