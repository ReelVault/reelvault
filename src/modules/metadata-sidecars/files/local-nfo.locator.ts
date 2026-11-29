import { readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
	KODI_SEASON_SUFFIX,
	MOVIE_NFO,
	REELVAULT_MOVIE_NFO,
	REELVAULT_SEASON_SUFFIX,
	REELVAULT_SERIES_NFO,
	REELVAULT_SNAPSHOT_SUFFIX,
	SERIES_NFO,
	seasonFileName,
	UNPADDED_SEASON_NFO,
} from "@/modules/metadata-sidecars/saver/sidecar-path.policy";
import { readSeasonFolderNumber } from "@/modules/recognition/utils/recognition.utils";
import { fileExists } from "@/utils/file.utils";
import { MemoryCache } from "@/utils/memory.cache";
import { getFileNameWithoutExt } from "@/utils/path.utils";

export interface LocalNfoChain {
	readonly movieDocument?: string | undefined;
	readonly seriesDocument?: string | undefined;
	readonly seasonDocument?: string | undefined;
	readonly episodeDocument?: string | undefined;
}

const MAX_SERIES_LOOKUP_DEPTH = 3;
const DIRECTORY_CACHE_TTL_MS = 60_000;
const DIRECTORY_CACHE_MAX_ENTRIES = 512;
/** One readdir per directory replaces the 13 per-candidate stats a video used to cost. */
const directoryEntries = new MemoryCache<Set<string>>({
	ttlMs: DIRECTORY_CACHE_TTL_MS,
	maxSize: DIRECTORY_CACHE_MAX_ENTRIES,
	name: "local-nfo-directories",
});

/** Drops one directory's listing, or every listing when no directory is given. */
export function invalidateLocalNfoDirectoryCache(directory?: string): void {
	if (directory === undefined) directoryEntries.clear();
	else directoryEntries.delete(directory);
}

/** Names of the files in `directory`, cached for the TTL. Missing/unreadable directories hold no sidecars. */
async function listDirectoryNames(directory: string): Promise<Set<string>> {
	const cached = directoryEntries.get(directory);
	if (cached !== null) return cached;

	let names: Set<string>;
	try {
		names = new Set(await readdir(directory, { withFileTypes: false }));
	} catch {
		names = new Set<string>();
	}
	directoryEntries.set(directory, names);

	return names;
}

async function hasDirectoryEntry(candidate: string): Promise<boolean> {
	let names: Set<string> | undefined;
	try {
		names = await listDirectoryNames(dirname(candidate));
	} catch {
		// A cache failure must not hide a sidecar that is actually on disk.
	}
	if (names === undefined) return await fileExists(candidate);

	return names.has(basename(candidate));
}

/**
 * Finds the NFO documents describing a video file, mirroring the Jellyfin
 * layout: `<basename>.nfo` / `movie.nfo` next to a film; `<basename>.nfo`,
 * `seasonNN.nfo` and the nearest parent `tvshow.nfo` for an episode. The app's
 * own `<name>.reelvault.nfo` snapshots (default sidecar flavor) are read as a
 * fallback when no standard document exists. All candidates are optional — a
 * file without sidecars yields an empty chain.
 */
export async function locateLocalNfoChain(videoPath: string, kind: "movie" | "tv_show"): Promise<LocalNfoChain> {
	const directory = dirname(videoPath);
	const baseName = getFileNameWithoutExt(videoPath);
	const lowerBaseName = baseName.toLowerCase();

	if (kind === "movie") {
		return {
			movieDocument: await firstExisting([
				join(directory, `${baseName}.nfo`),
				join(directory, `${lowerBaseName}.nfo`),
				join(directory, MOVIE_NFO),
				join(directory, `${baseName}${REELVAULT_SNAPSHOT_SUFFIX}`),
				join(directory, `${lowerBaseName}${REELVAULT_SNAPSHOT_SUFFIX}`),
				join(directory, REELVAULT_MOVIE_NFO),
			]),
		};
	}

	const seasonNumber = readSeasonFolderNumber(basename(directory));
	const paddedSeasonName = seasonNumber === undefined ? undefined : seasonFileName(seasonNumber, KODI_SEASON_SUFFIX);
	const paddedReelvaultSeasonName = seasonNumber === undefined ? undefined : seasonFileName(seasonNumber, REELVAULT_SEASON_SUFFIX);

	return {
		episodeDocument: await firstExisting([
			join(directory, `${baseName}.nfo`),
			join(directory, `${lowerBaseName}.nfo`),
			join(directory, `${baseName}${REELVAULT_SNAPSHOT_SUFFIX}`),
			join(directory, `${lowerBaseName}${REELVAULT_SNAPSHOT_SUFFIX}`),
		]),
		seasonDocument: await firstExisting([
			...(paddedSeasonName ? [join(directory, paddedSeasonName)] : []),
			join(directory, UNPADDED_SEASON_NFO),
			...(paddedReelvaultSeasonName ? [join(directory, paddedReelvaultSeasonName)] : []),
		]),
		seriesDocument: await findUpwards(directory, [SERIES_NFO, REELVAULT_SERIES_NFO]),
	};
}

async function firstExisting(candidates: string[]): Promise<string | undefined> {
	for (const candidate of candidates) {
		if (await hasDirectoryEntry(candidate)) return candidate;
	}

	return undefined;
}

/** Nearest ancestor directory containing any of `fileNames` (first name wins per level). */
async function findUpwards(startDirectory: string, fileNames: readonly string[]): Promise<string | undefined> {
	let directory = startDirectory;
	for (let depth = 0; depth < MAX_SERIES_LOOKUP_DEPTH; depth++) {
		for (const fileName of fileNames) {
			const candidate = join(directory, fileName);
			if (await hasDirectoryEntry(candidate)) return candidate;
		}

		const parent = dirname(directory);
		if (parent === directory) return undefined;

		directory = parent;
	}

	return undefined;
}
