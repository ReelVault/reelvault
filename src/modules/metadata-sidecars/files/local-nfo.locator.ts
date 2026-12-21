import { basename, dirname, join } from "node:path";

import {
	KODI_SEASON_SUFFIX,
	MOVIE_NFO,
	REELVAULT_MOVIE_NFO,
	REELVAULT_SEASON_SUFFIX,
	REELVAULT_SERIES_NFO,
	REELVAULT_SNAPSHOT_SUFFIX,
	seasonFileName,
	SERIES_NFO,
	UNPADDED_SEASON_NFO,
} from "@/modules/metadata-sidecars/saver/sidecar-path.policy";
import { readSeasonFolderNumber } from "@/modules/recognition/utils/recognition.utils";
import type { LibraryPathPolicies } from "@/repositories/libraries/reads.reader";
import {
	nfoCaseInsensitiveForPath,
	nfoLookupDepthForPath,
	resolveNfoCaseInsensitive,
	resolveNfoLookupDepth,
} from "@/services/policies/library-policy.service";
import { type DirectoryEntry, invalidateDirectoryListingCache, listDirectoryEntriesCached } from "@/utils/filesystem/directory.utils";
import { fileExists } from "@/utils/filesystem/file.utils";
import { getFileNameWithoutExt } from "@/utils/filesystem/path.utils";

export interface LocalNfoChain {
	readonly movieDocument?: string | undefined;
	readonly seriesDocument?: string | undefined;
	readonly seasonDocument?: string | undefined;
	readonly episodeDocument?: string | undefined;
}

export interface LocalNfoLookupOptions {
	/** Overrides the platform default; lets tests exercise both name-matching modes anywhere. */
	readonly caseInsensitive?: boolean | undefined;
	/**
	 * Library-path policy entries loaded once by the caller for a whole batch
	 * (the scanner), resolved synchronously instead of two DB queries per
	 * file. A batch snapshot: an admin policy change mid-scan applies to the
	 * next scan, not to files already being located. Omit to resolve both
	 * policies from the database for this one file.
	 */
	readonly pathPolicyEntries?: readonly LibraryPathPolicies[] | undefined;
}

export interface DirectoryNames {
	readonly exact: Set<string>;
	/**
	 * Folded name to the directory entry as it is spelled on disk. Built on
	 * the first case-insensitive lookup; undefined while every lookup on this
	 * directory was exact, so the common path pays neither the duplicated
	 * lowercase strings nor the map.
	 */
	folded: Map<string, string> | undefined;
}

/** Heap allowance per Set/Map entry beyond its name characters (slot + string header). */
const DIRECTORY_NAME_ENTRY_BYTES = 64;

/** The exact-name listing of a directory; the folded map is built lazily (see {@link DirectoryNames}). */
export function buildDirectoryNames(names: readonly string[]): DirectoryNames {
	return { exact: new Set(names), folded: undefined };
}

/**
 * Heap weight of one retained directory name index: each name at 2 bytes
 * per code unit (the UTF-16 width a non-ASCII name takes) plus its Set/Map
 * slot. Folded keys are new lowercase strings, so they are weighed when the
 * folded map exists; the exact spellings they point at are already counted.
 */
export function weighDirectoryNames(names: DirectoryNames): number {
	let bytes = 0;
	for (const name of names.exact) bytes += name.length * 2 + DIRECTORY_NAME_ENTRY_BYTES;
	if (names.folded) {
		for (const folded of names.folded.keys()) bytes += folded.length * 2 + DIRECTORY_NAME_ENTRY_BYTES;
	}

	return bytes;
}

const DEFAULT_SERIES_LOOKUP_DEPTH = 3;
const MAX_SERIES_LOOKUP_DEPTH = 10;

/**
 * Exact/folded name indexes over the shared cached listing of a directory,
 * keyed by the listing array itself: the index lives exactly as long as the
 * cached listing it was built from (the same pattern the subtitle index
 * uses), so the locator keeps no second listing cache of its own. One
 * readdir per directory — bounded by the storage-health deadline — replaces
 * the 13 per-candidate stats a video used to cost, and a directory already
 * listed for subtitles costs no second read here. Entry types are ignored:
 * any listed name matches, as the raw readdir names did.
 */
const directoryNamesByListing = new WeakMap<DirectoryEntry[], DirectoryNames>();

function directoryNamesFor(entries: DirectoryEntry[]): DirectoryNames {
	let names = directoryNamesByListing.get(entries);
	if (!names) {
		names = buildDirectoryNames(entries.map((entry) => entry.name));
		directoryNamesByListing.set(entries, names);
	}

	return names;
}

/** Drops one directory's listing, or every listing when no directory is given. */
export function invalidateLocalNfoDirectoryCache(directory?: string): void {
	invalidateDirectoryListingCache(directory);
}

/**
 * Names of the files in `directory`, from the shared listing cache. A failed
 * listing returns undefined for this call only — a transient EACCES/ENOENT
 * must not poison the cache with an empty listing for the whole TTL.
 */
async function listDirectoryNames(directory: string): Promise<DirectoryNames | undefined> {
	const entries = await listDirectoryEntriesCached(directory);
	if (entries === undefined) return undefined;

	return directoryNamesFor(entries);
}

/**
 * The folded name map of a directory, built and retained on first use for as
 * long as the listing it derives from stays cached.
 */
function foldedNames(names: DirectoryNames): Map<string, string> {
	if (names.folded) return names.folded;

	const folded = new Map<string, string>();
	for (const name of names.exact) folded.set(name.toLowerCase(), name);
	names.folded = folded;

	return folded;
}

/**
 * Resolves one candidate name against an already-loaded directory listing. An
 * exact match keeps the requested spelling; a case-insensitive match returns
 * the on-disk name, so callers stat a real path on a case-sensitive filesystem.
 */
function resolveListedEntry(directory: string, names: DirectoryNames, candidate: string, caseInsensitive: boolean): string | undefined {
	const name = basename(candidate);
	if (names.exact.has(name)) return candidate;
	if (!caseInsensitive) return undefined;

	const actual = foldedNames(names).get(name.toLowerCase());

	return actual === undefined ? undefined : join(directory, actual);
}

/**
 * Finds the NFO documents describing a video file, mirroring the Jellyfin
 * layout: `<basename>.nfo` / `movie.nfo` next to a film; `<basename>.nfo`,
 * `seasonNN.nfo` and the nearest parent `tvshow.nfo` for an episode. The app's
 * own `<name>.reelvault.nfo` snapshots (default sidecar flavor) are read as a
 * fallback when no standard document exists. All candidates are optional — a
 * file without sidecars yields an empty chain.
 */
export async function locateLocalNfoChain(
	videoPath: string,
	kind: "movie" | "tv_show",
	options?: LocalNfoLookupOptions,
): Promise<LocalNfoChain> {
	const directory = dirname(videoPath);
	const baseName = getFileNameWithoutExt(videoPath);
	const lowerBaseName = baseName.toLowerCase();
	const entries = options?.pathPolicyEntries;
	let resolvedDepth: number;
	let resolvedCaseInsensitive: boolean;
	if (entries === undefined) {
		[resolvedDepth, resolvedCaseInsensitive] = await Promise.all([resolveNfoLookupDepth(videoPath), resolveNfoCaseInsensitive(videoPath)]);
	} else {
		resolvedDepth = nfoLookupDepthForPath(entries, videoPath);
		resolvedCaseInsensitive = nfoCaseInsensitiveForPath(entries, videoPath);
	}
	const lookupDepth = boundLookupDepth(resolvedDepth);
	const caseInsensitive = options?.caseInsensitive ?? resolvedCaseInsensitive;

	if (kind === "movie") {
		return {
			movieDocument: await firstExisting(
				directory,
				[
					join(directory, `${baseName}.nfo`),
					join(directory, `${lowerBaseName}.nfo`),
					join(directory, MOVIE_NFO),
					join(directory, `${baseName}${REELVAULT_SNAPSHOT_SUFFIX}`),
					join(directory, `${lowerBaseName}${REELVAULT_SNAPSHOT_SUFFIX}`),
					join(directory, REELVAULT_MOVIE_NFO),
				],
				caseInsensitive,
			),
		};
	}

	const seasonNumber = readSeasonFolderNumber(basename(directory));
	const paddedSeasonName = seasonNumber === undefined ? undefined : seasonFileName(seasonNumber, KODI_SEASON_SUFFIX);
	const paddedReelvaultSeasonName = seasonNumber === undefined ? undefined : seasonFileName(seasonNumber, REELVAULT_SEASON_SUFFIX);

	return {
		episodeDocument: await firstExisting(
			directory,
			[
				join(directory, `${baseName}.nfo`),
				join(directory, `${lowerBaseName}.nfo`),
				join(directory, `${baseName}${REELVAULT_SNAPSHOT_SUFFIX}`),
				join(directory, `${lowerBaseName}${REELVAULT_SNAPSHOT_SUFFIX}`),
			],
			caseInsensitive,
		),
		seasonDocument: await firstExisting(
			directory,
			[
				...(paddedSeasonName ? [join(directory, paddedSeasonName)] : []),
				join(directory, UNPADDED_SEASON_NFO),
				...(paddedReelvaultSeasonName ? [join(directory, paddedReelvaultSeasonName)] : []),
			],
			caseInsensitive,
		),
		seriesDocument: await findUpwards(directory, [SERIES_NFO, REELVAULT_SERIES_NFO], caseInsensitive, lookupDepth),
	};
}

function boundLookupDepth(depth: number): number {
	if (!Number.isFinite(depth)) return DEFAULT_SERIES_LOOKUP_DEPTH;

	return Math.min(MAX_SERIES_LOOKUP_DEPTH, Math.max(1, Math.trunc(depth)));
}

/**
 * The first candidate present in `directory`, resolved against one listing of
 * that directory. A failed listing falls back to a per-candidate exists check
 * for this call only, exactly as a failed readdir did per candidate before.
 */
async function firstExisting(directory: string, candidates: readonly string[], caseInsensitive: boolean): Promise<string | undefined> {
	const names = await listDirectoryNames(directory);
	if (names !== undefined) {
		for (const candidate of candidates) {
			const resolved = resolveListedEntry(directory, names, candidate, caseInsensitive);
			if (resolved) return resolved;
		}

		return undefined;
	}

	for (const candidate of candidates) {
		if (await fileExists(candidate)) return candidate;
	}

	return undefined;
}

/** Nearest ancestor directory containing any of `fileNames` (first name wins per level). */
async function findUpwards(
	startDirectory: string,
	fileNames: readonly string[],
	caseInsensitive: boolean,
	maxDepth: number,
): Promise<string | undefined> {
	let directory = startDirectory;
	for (let depth = 0; depth < maxDepth; depth++) {
		const names = await listDirectoryNames(directory);
		for (const fileName of fileNames) {
			const candidate = join(directory, fileName);
			if (names !== undefined) {
				const resolved = resolveListedEntry(directory, names, candidate, caseInsensitive);
				if (resolved) return resolved;
			} else if (await fileExists(candidate)) {
				return candidate;
			}
		}

		const parent = dirname(directory);
		if (parent === directory) return undefined;

		directory = parent;
	}

	return undefined;
}
