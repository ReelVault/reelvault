/**
 * Library-path policy pick A/B (BUG-017): the shipped `pickPathPolicy` loop
 * against a faithful copy of the original direct loop and the d958e2dc
 * `map + longestMatchingRootIndex` shape, over 64 entries with nested roots.
 * The same direct-vs-map pair is measured for the subtitle/trickplay pick
 * logic (their loads stay outside the pick), and the sidecar resolver —
 * whose roots are resolved once per batch — compares the shipped helper
 * against a direct loop over the pre-resolved roots.
 *
 *   bun run benchmark library-policy
 *
 * Every variant must return the identical decision or no winner is declared.
 */

import { resolve } from "node:path";

import { compare, group } from "benchkit";

import { serverConfig } from "@/config/server/server.config";
import { prepareStorageRoots, resolveMetadataStorageMode } from "@/modules/metadata-sidecars/sidecar-storage.utils";
import type { SidecarStorageLibrary } from "@/modules/metadata-sidecars/sidecar.types";
import type { LibraryPathPolicies } from "@/repositories/libraries/reads.reader";
import { downloadsPolicyForPath } from "@/services/policies/library-policy.service";
import { isSubpath, longestMatchingRootIndex } from "@/utils/filesystem/path.utils";

export const meta = { optIn: true, description: "library-path policy pick: shipped loop vs original direct loop vs map+helper (BUG-017)" };

type DownloadsPolicy = "inherit" | "enabled" | "disabled";

function serverDownloadsPolicy(): "enabled" | "disabled" {
	return serverConfig.downloads.enabled ? "enabled" : "disabled";
}

/** The pre-d958e2dc pick: one direct loop over the WeakMap-memoized resolved entries, no per-call allocation. */
function pickDirect<T>(
	resolved: ReadonlyArray<{ entry: LibraryPathPolicies; root: string }>,
	filePath: string,
	fallback: T,
	pathValue: (entry: LibraryPathPolicies) => T | null | undefined,
	libraryValue: (entry: LibraryPathPolicies) => T | null | undefined,
): T {
	const target = resolve(filePath);
	let bestLength = -1;
	let best: T | null | undefined;
	let libraryOverride: T | null | undefined;
	for (const { entry, root } of resolved) {
		if (root.length <= bestLength || (target !== root && !isSubpath(target, root))) continue;
		bestLength = root.length;
		best = pathValue(entry);
		libraryOverride = libraryValue(entry);
	}

	return best ?? libraryOverride ?? fallback;
}

/** The d958e2dc shape: a fresh roots array per call, then the shared index helper. */
function pickViaMapHelper<T>(
	resolved: ReadonlyArray<{ entry: LibraryPathPolicies; root: string }>,
	filePath: string,
	fallback: T,
	pathValue: (entry: LibraryPathPolicies) => T | null | undefined,
	libraryValue: (entry: LibraryPathPolicies) => T | null | undefined,
): T {
	const index = longestMatchingRootIndex(
		resolved.map(({ root }) => root),
		resolve(filePath),
	);
	const match = index === undefined ? undefined : resolved[index];
	if (!match) return fallback;

	return pathValue(match.entry) ?? libraryValue(match.entry) ?? fallback;
}

const NESTED_ROOTS = ["/media", "/media/movies", "/media/movies/4k", "/media/tv", "/media/tv/shows", "/media/music"] as const;
const FLAT_ROOTS = Array.from({ length: 58 }, (_, index) => `/data/library-${String(index).padStart(2, "0")}`);

/** Deterministic interleave so the longest root is not simply last: sorted by index*37 mod 64. */
const ROOTS = [...NESTED_ROOTS, ...FLAT_ROOTS]
	.map((path, index) => ({ path, key: (index * 37) % 64 }))
	.toSorted((left, right) => left.key - right.key)
	.map(({ path }) => path);

function downloadsPolicyForBench(path: string, index: number): "enabled" | "disabled" | null {
	if (path === "/media/movies/4k") return null;

	return index % 3 === 0 ? "disabled" : "enabled";
}

/** 64 entries; the deepest nested root inherits at path level so the library slot decides. */
const ENTRIES: LibraryPathPolicies[] = ROOTS.map((path, index) => ({
	id: `path-${index}`,
	libraryId: `library-${Math.floor(index / 8)}`,
	path,
	isActive: true,
	downloadsPolicy: downloadsPolicyForBench(path, index),
	libraryDownloadsPolicy: index % 2 === 0 ? "enabled" : "disabled",
}));

/** Resolved once here, the way the shipped WeakMap memo holds them across picks. */
const RESOLVED = ENTRIES.map((entry) => ({ entry, root: resolve(entry.path) }));

function downloadsDirect(filePath: string): "enabled" | "disabled" {
	const policy = pickDirect<DownloadsPolicy>(
		RESOLVED,
		filePath,
		serverDownloadsPolicy(),
		(entry) => entry.downloadsPolicy,
		(entry) => entry.libraryDownloadsPolicy,
	);

	return policy === "inherit" ? serverDownloadsPolicy() : policy;
}

function downloadsViaMap(filePath: string): "enabled" | "disabled" {
	const policy = pickViaMapHelper<DownloadsPolicy>(
		RESOLVED,
		filePath,
		serverDownloadsPolicy(),
		(entry) => entry.downloadsPolicy,
		(entry) => entry.libraryDownloadsPolicy,
	);

	return policy === "inherit" ? serverDownloadsPolicy() : policy;
}

const POLICY_TARGETS = [
	"deep nested hit (/media/movies/4k/…)",
	"nested hit (/media/tv/shows/…)",
	"shallow hit (/media/…)",
	"miss (/elsewhere/…)",
] as const;
const POLICY_FILES = [
	"/media/movies/4k/Some Film (2024)/Some Film 2160p.mkv",
	"/media/tv/shows/Some Show/Season 01/Some Show S01E01.mkv",
	"/media/other/Some Title/file.mkv",
	"/elsewhere/Some Title/file.mkv",
] as const;

group("library-policy pick (per call, 64 entries)", () => {
	for (const [index, label] of POLICY_TARGETS.entries()) {
		const filePath = POLICY_FILES[index] ?? "";
		compare(`library-policy pick: ${label}`, {
			variants: [
				{ name: "shipped downloadsPolicyForPath", fn: () => downloadsPolicyForPath(ENTRIES, filePath) },
				{ name: "direct loop (original)", fn: () => downloadsDirect(filePath) },
				{ name: "map + helper (d958e2dc)", fn: () => downloadsViaMap(filePath) },
			],
			batch: 128,
			equal: (a, b) => a === b,
		});
	}
});

// The subtitle pick (resolveSubtitleStorageMode) and both trickplay picks
// share this loop shape over path rows; their DB/library loads are outside
// the pick, so the copies below measure the pick alone.
interface PickPathRow {
	path: string;
	mode: string | null;
}

function pickModeForBench(path: string, index: number): string | null {
	if (path === "/media/movies/4k") return null;

	return index % 2 === 0 ? "sidecar" : "global";
}

const PICK_PATHS: PickPathRow[] = ROOTS.map((path, index) => ({
	path,
	mode: pickModeForBench(path, index),
}));

function pickModeDirect(filePath: string): string {
	const target = resolve(filePath);
	let bestLength = -1;
	let best: string | null | undefined;
	for (const libraryPath of PICK_PATHS) {
		const root = resolve(libraryPath.path);
		if (root.length <= bestLength || (target !== root && !isSubpath(target, root))) continue;
		bestLength = root.length;
		best = libraryPath.mode;
	}

	return best ?? "global";
}

function pickModeViaMap(filePath: string): string {
	const index = longestMatchingRootIndex(
		PICK_PATHS.map((libraryPath) => resolve(libraryPath.path)),
		resolve(filePath),
	);
	const matched = index === undefined ? undefined : PICK_PATHS[index];

	return matched?.mode ?? "global";
}

group("subtitle/trickplay pick (per call, 64 paths, resolve per root)", () => {
	for (const [index, label] of POLICY_TARGETS.entries()) {
		const filePath = POLICY_FILES[index] ?? "";
		compare(`subtitle/trickplay pick: ${label}`, {
			variants: [
				{ name: "direct loop (original)", fn: () => pickModeDirect(filePath) },
				{ name: "map + helper (d958e2dc)", fn: () => pickModeViaMap(filePath) },
			],
			batch: 128,
			equal: (a, b) => a === b,
		});
	}
});

// The sidecar resolver's roots are resolved once per batch
// (prepareStorageRoots), so the shipped helper allocates nothing per call.
function sidecarModeForBench(path: string, index: number): "database" | "database_and_sidecar" | "sidecar" {
	if (path === "/media/movies/4k") return "sidecar";

	return index % 2 === 0 ? "database_and_sidecar" : "database";
}

const SIDECAR_LIBRARY: SidecarStorageLibrary = {
	metadataStorageMode: "database",
	paths: ROOTS.map((path, index) => ({
		path,
		metadataStorageMode: sidecarModeForBench(path, index),
	})),
};
const SIDECAR_ROOTS = prepareStorageRoots(SIDECAR_LIBRARY);

function sidecarDirect(filePath: string): string {
	const target = resolve(filePath);
	let bestIndex: number | undefined;
	let bestLength = -1;
	for (let index = 0; index < SIDECAR_ROOTS.resolved.length; index++) {
		const root = SIDECAR_ROOTS.resolved[index] ?? "";
		if ((target === root || isSubpath(target, root)) && root.length > bestLength) {
			bestIndex = index;
			bestLength = root.length;
		}
	}
	if (bestIndex === undefined) return SIDECAR_LIBRARY.metadataStorageMode;

	return SIDECAR_ROOTS.paths[bestIndex]?.metadataStorageMode ?? SIDECAR_LIBRARY.metadataStorageMode;
}

group("sidecar storage mode (per call, 64 pre-resolved roots)", () => {
	for (const [index, label] of POLICY_TARGETS.entries()) {
		const filePath = POLICY_FILES[index] ?? "";
		compare(`sidecar storage mode: ${label}`, {
			variants: [
				{ name: "shipped resolveMetadataStorageMode", fn: () => resolveMetadataStorageMode(SIDECAR_LIBRARY, filePath, SIDECAR_ROOTS) },
				{ name: "direct loop (pre-resolved roots)", fn: () => sidecarDirect(filePath) },
			],
			batch: 128,
			equal: (a, b) => a === b,
		});
	}
});
