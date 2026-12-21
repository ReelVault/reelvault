import { basename, dirname, join, relative, resolve } from "node:path";

import {
	EXPORTED_TITLE_BACKDROP_NAME,
	EXPORTED_TITLE_POSTER_NAME,
	SEASON_POSTER_SUFFIX,
} from "@/modules/metadata-sidecars/files/artwork.constants";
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
import { parseSidecarSubtitleName } from "@/modules/scanner/processing/sidecar-subtitles.utils";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { subtitlesRepository } from "@/repositories/subtitles/subtitles.repository";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { scanFilesWithStats } from "@/utils/filesystem/directory.utils";
import { getExtension, getFileNameWithoutExt, isSubpath, normalizePath } from "@/utils/filesystem/path.utils";

import type { OrphanSidecarRecord, OrphanSidecarType } from "./orphan-sidecars.types";

/** Bounds for one report scan: a report is an admin view, never an unbounded disk walk. */
export const ORPHAN_SCAN_MAX_DEPTH = 10;
export const ORPHAN_SCAN_MAX_PATHS = 50;
export const ORPHAN_SCAN_MAX_CANDIDATES = 10_000;
const REPORT_TTL_MS = 60_000;
const REPORT_KEY = "report";

const SCAN_EXTENSIONS = ["nfo", "bak", "srt", "ass", "ssa", "jpg"] as const;
const SUBTITLE_EXTENSIONS = new Set(["srt", "ass", "ssa"]);
const NFO_BACKUP_SUFFIX = ".nfo.bak";
const ARTWORK_NAMES = new Set(
	[EXPORTED_TITLE_POSTER_NAME, EXPORTED_TITLE_BACKDROP_NAME, "folder.jpg", "backdrop.jpg", "landscape.jpg"].map((name) =>
		name.toLowerCase(),
	),
);
const SEASON_POSTER_REGEX = /^season\d+-poster\.jpg$/;
const EPISODE_THUMB_REGEX = /^.+?-thumb\.jpg$/;

/** Only these names are sidecars ReelVault writes or reads; a user's `notes.txt` or `family.jpg` is not a report row. */
export function classifySidecar(fileName: string): OrphanSidecarType | undefined {
	const name = fileName.toLowerCase();
	if (name.endsWith(".nfo") || name.endsWith(NFO_BACKUP_SUFFIX)) return "nfo";
	if (SUBTITLE_EXTENSIONS.has(getExtension(name).slice(1))) return "subtitle";
	if (ARTWORK_NAMES.has(name) || SEASON_POSTER_REGEX.test(name) || EPISODE_THUMB_REGEX.test(name)) return "artwork";

	return undefined;
}

interface OwnershipIndex {
	/** Lower-cased, normalized paths of every sidecar name derived from a known media file. */
	readonly derivedPaths: Set<string>;
	/** Lower-cased paths of file-backed subtitle rows. */
	readonly subtitlePaths: Set<string>;
	/** Lower-cased media base names per directory, for `<videoBase>.<lang>.srt` sidecars. */
	readonly basesByDirectory: Map<string, string[]>;
}

function lowerKey(path: string): string {
	return normalizePath(path).toLowerCase();
}

function addDerived(index: OwnershipIndex, directory: string, name: string, backup = false): void {
	index.derivedPaths.add(lowerKey(join(directory, name)));
	if (backup) index.derivedPaths.add(lowerKey(join(directory, `${name}.bak`)));
}

/**
 * NFO documents and title artwork are shared by every video in a movie/show folder, so the folder owns their names.
 * Each directory is expanded once per index build: the derived keys are a pure function of the directory,
 * so later files in the same folder (or reaching it as an ancestor) would only re-add keys already present.
 */
function addFolderDocuments(index: OwnershipIndex, directory: string, processedDirectories: Set<string>): void {
	if (processedDirectories.has(directory)) return;
	processedDirectories.add(directory);

	for (const name of [MOVIE_NFO, REELVAULT_MOVIE_NFO, SERIES_NFO, REELVAULT_SERIES_NFO, UNPADDED_SEASON_NFO]) {
		addDerived(index, directory, name, true);
	}
	for (const name of ARTWORK_NAMES) addDerived(index, directory, name);
}

/**
 * Derives every sidecar path a known media file can own, mirroring the NFO
 * locator, the artwork exporter and the sidecar subtitle importer. No disk I/O
 * happens here: the scan result is intersected with this index afterwards.
 */
export function buildOwnershipIndex(mediaFiles: ReadonlyArray<{ filePath: string }>, subtitlePaths: Iterable<string>): OwnershipIndex {
	const index: OwnershipIndex = {
		derivedPaths: new Set(),
		subtitlePaths: new Set([...subtitlePaths].map((path) => lowerKey(path))),
		basesByDirectory: new Map(),
	};
	const processedFolderDirectories = new Set<string>();

	for (const mediaFile of mediaFiles) {
		const fullPath = normalizePath(mediaFile.filePath);
		const directory = dirname(fullPath);
		const base = getFileNameWithoutExt(fullPath);
		const lowerBase = base.toLowerCase();

		for (const name of [base, lowerBase]) {
			addDerived(index, directory, `${name}.nfo`, true);
			addDerived(index, directory, `${name}${REELVAULT_SNAPSHOT_SUFFIX}`, true);
			addDerived(index, directory, `${name}-thumb.jpg`);
		}

		const seasonNumber = readSeasonFolderNumber(basename(directory));
		if (seasonNumber !== undefined) {
			addDerived(index, directory, seasonFileName(seasonNumber, KODI_SEASON_SUFFIX), true);
			addDerived(index, directory, seasonFileName(seasonNumber, REELVAULT_SEASON_SUFFIX), true);
			addDerived(index, directory, seasonFileName(seasonNumber, SEASON_POSTER_SUFFIX));
		}

		addFolderDocuments(index, directory, processedFolderDirectories);
		// Series/title documents live up to three levels above an episode, as in
		// `locateLocalNfoChain`. Stop at the filesystem root.
		let ancestor = directory;
		for (let depth = 0; depth < 3; depth++) {
			const parent = dirname(ancestor);
			if (parent === ancestor) break;
			addFolderDocuments(index, parent, processedFolderDirectories);
			ancestor = parent;
		}

		const directoryKey = directory.toLowerCase();
		const bases = index.basesByDirectory.get(directoryKey);
		if (bases) bases.push(lowerBase);
		else index.basesByDirectory.set(directoryKey, [lowerBase]);
	}

	return index;
}

/** Whether a scanned sidecar still belongs to a known media file or subtitle row. */
export function isOwnedSidecar(filePath: string, type: OrphanSidecarType, index: OwnershipIndex): boolean {
	const fullPath = normalizePath(filePath);
	const key = lowerKey(fullPath);
	if (index.derivedPaths.has(key) || index.subtitlePaths.has(key)) return true;
	if (type !== "subtitle") return false;

	const bases = index.basesByDirectory.get(dirname(fullPath).toLowerCase()) ?? [];
	const fileName = basename(fullPath);

	return bases.some((base) => parseSidecarSubtitleName(base, fileName) !== null);
}

/** Relative path reported to clients; forward slashes on every platform. */
export function toRelativePath(root: string, filePath: string): string {
	return normalizePath(relative(root, filePath));
}

const reportCache = new MemoryCache<readonly OrphanSidecarRecord[]>({
	ttlMs: REPORT_TTL_MS,
	maxSize: 1,
	name: "orphan-sidecars-report",
});

/**
 * Bounded, cacheable scan of the active library paths. Only ReelVault-managed
 * sidecar names are collected, and anything derived from a known media file or
 * a file-backed subtitle row is excluded, so user files are never reported.
 */
export async function detectOrphanSidecars(signal?: AbortSignal): Promise<readonly OrphanSidecarRecord[]> {
	throwIfAborted(signal);

	const [roots, libraries, mediaFiles, subtitlePaths] = await Promise.all([
		librariesRepository.findActiveLibraryPaths(),
		librariesRepository.findMany({}),
		collectMediaStoragePaths(),
		subtitlesRepository.findAllFilePaths(),
	]);
	throwIfAborted(signal);

	const names = new Map(libraries.map((library) => [library.id, library.name]));
	const ownership = buildOwnershipIndex(mediaFiles, subtitlePaths);
	const scannedRoots = roots.slice(0, ORPHAN_SCAN_MAX_PATHS).toSorted((a, b) => b.path.length - a.path.length);
	const records: OrphanSidecarRecord[] = [];

	for (const root of scannedRoots) {
		throwIfAborted(signal);
		const files = await scanFilesWithStats(resolve(root.path), [...SCAN_EXTENSIONS], ORPHAN_SCAN_MAX_DEPTH, signal);
		for (const file of files) {
			if (records.length >= ORPHAN_SCAN_MAX_CANDIDATES) break;

			const type = classifySidecar(basename(file.filePath));
			if (type === undefined || isOwnedSidecar(file.filePath, type, ownership)) continue;
			if (!isSubpath(file.filePath, root.path)) continue;

			records.push({
				relativePath: toRelativePath(root.path, file.filePath),
				absolutePath: normalizePath(file.filePath),
				type,
				size: file.size,
				modifiedAtMs: file.mtimeMs,
				libraryId: root.libraryId,
				libraryName: names.get(root.libraryId) ?? root.libraryId,
				libraryRoot: normalizePath(resolve(root.path)),
			});
		}
	}

	return records.toSorted((a, b) => a.relativePath.localeCompare(b.relativePath));
}

async function collectMediaStoragePaths(): Promise<Array<{ filePath: string }>> {
	const files: Array<{ filePath: string }> = [];
	await mediaRepository.scanAllStoragePaths((rows) => {
		for (const row of rows) files.push({ filePath: row.filePath });
	});

	return files;
}

/** One report per minute, shared by list, actions and export; actions clear it after a successful write. */
export async function getOrphanSidecarReport(signal?: AbortSignal): Promise<readonly OrphanSidecarRecord[]> {
	return await reportCache.getOrSet(REPORT_KEY, async () => await detectOrphanSidecars(signal));
}

export function invalidateOrphanSidecarReport(): void {
	reportCache.clear();
}
