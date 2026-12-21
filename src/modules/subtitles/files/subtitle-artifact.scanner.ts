import { basename, extname, join, resolve } from "node:path";

import { systemResourcesService } from "@/config/system-resources.service";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { directoryExists, scanFilesWithStats, type ScannedFileEntry } from "@/utils/filesystem/directory.utils";
import { boundedFileExists } from "@/utils/filesystem/file.utils";
import { isSubpath } from "@/utils/filesystem/path.utils";

import { SUBTITLE_GLOBAL_DIR, type SubtitleVttLocation } from "./subtitle-storage.utils";

interface SubtitleVttScanRoot {
	readonly root: string;
	readonly maxDepth: number;
}

/**
 * The bounded roots an extracted rendition can live under. The central tree is
 * three levels deep (`<2>/<sha256>/<id>.vtt`); the legacy flat files and the
 * sidecar folders are one level deep. The sidecar folders are handed in by
 * the caller — the folder at each library root and the folder beside every
 * indexed media file — because a video in a subfolder keeps its renditions
 * in its own folder, which a library-root scan cannot reach. Uploaded
 * subtitles under their own tree are deliberately not scanned — they are
 * referenced by a row's source path.
 */
function subtitleVttScanRoots(subtitlesRoot: string, sidecarDirectories: readonly string[]): SubtitleVttScanRoot[] {
	const roots: SubtitleVttScanRoot[] = [
		{ root: subtitlesRoot, maxDepth: 1 },
		{ root: join(subtitlesRoot, SUBTITLE_GLOBAL_DIR), maxDepth: 3 },
		...sidecarDirectories.map((directory) => ({ root: resolve(directory), maxDepth: 1 })),
	];
	const byRoot = new Map<string, SubtitleVttScanRoot>();
	for (const scanRoot of roots) {
		if (!byRoot.has(scanRoot.root)) byRoot.set(scanRoot.root, scanRoot);
	}

	return [...byRoot.values()];
}

/** Scans every root for one extension set, deduplicated by path; missing roots are skipped. */
async function scanArtifactRoots(
	roots: readonly SubtitleVttScanRoot[],
	extensions: readonly string[],
	signal?: AbortSignal,
): Promise<ScannedFileEntry[]> {
	// One folder per indexed media file can mean thousands of roots; the
	// existence probes run at IO concurrency, never all at once.
	const scans = await mapConcurrent(
		roots,
		systemResourcesService.getIoConcurrency(),
		async ({ root, maxDepth }) => {
			if (!(await directoryExists(root))) return [];

			return await scanFilesWithStats(root, extensions, maxDepth, signal);
		},
		signal,
	);
	const byPath = new Map<string, ScannedFileEntry>();
	for (const scan of scans) {
		for (const file of scan) byPath.set(file.filePath, file);
	}

	return [...byPath.values()];
}

/**
 * Reads every extracted VTT file under the known cache roots; missing roots are skipped.
 * With `maxBytes`, roots are scanned in order and the scan stops once the
 * deduplicated bytes reach the cap; the caller that passes a cap only acts
 * on reaching it, so a stopped scan's partial paths are never a complete
 * index presented as one.
 */
export async function scanSubtitleVttArtifacts(
	subtitlesRoot: string,
	sidecarDirectories: readonly string[],
	signal?: AbortSignal,
	maxBytes?: number,
): Promise<ScannedFileEntry[]> {
	const roots = subtitleVttScanRoots(subtitlesRoot, sidecarDirectories);
	if (maxBytes === undefined) return await scanArtifactRoots(roots, [".vtt"], signal);

	const byPath = new Map<string, ScannedFileEntry>();
	let totalBytes = 0;
	const merge = (entries: readonly ScannedFileEntry[]): number => {
		let entriesBytes = 0;
		for (const file of entries) {
			entriesBytes += file.size;
			if (!byPath.has(file.filePath)) totalBytes += file.size;
			byPath.set(file.filePath, file);
		}

		return entriesBytes;
	};

	for (const { root, maxDepth } of roots) {
		const bytesBefore = totalBytes;
		if (!(await directoryExists(root))) continue;

		const entries = await scanFilesWithStats(root, [".vtt"], maxDepth, signal, { maxBytes: maxBytes - bytesBefore });
		const entriesBytes = merge(entries);
		if (totalBytes >= maxBytes) break;
		// Stopped short only when duplicate paths inflated the root's own
		// count; rescan this root uncapped so the total is a complete scan's.
		if (bytesBefore + entriesBytes >= maxBytes) {
			merge(await scanFilesWithStats(root, [".vtt"], maxDepth, signal));
			if (totalBytes >= maxBytes) break;
		}
	}

	return [...byPath.values()];
}

/**
 * The unpublished siblings written beside their targets before renaming into
 * place (`createTempPath`): `<subtitleId>.vtt.<uuid>.tmp` for a copy or
 * extraction, and `manifest.json.<uuid>.tmp` (`writeFileAtomic`) for the cache
 * manifest in the same folders. Only these shapes are ours to sweep — an
 * unrelated `.tmp` file in a sidecar folder is not a cache artifact. Telling a
 * live copy from an abandoned one is the caller's age gate, not this scan's.
 */
const ABANDONED_TEMP_NAME = /(?:\.vtt\.[0-9a-f-]+|manifest\.json\.[0-9a-f-]+)\.tmp$/i;

/** The two artifact kinds one cache walk yields: extracted renditions and abandoned temporaries. */
export interface SubtitleCacheArtifacts {
	readonly renditions: ScannedFileEntry[];
	readonly temporaryFiles: ScannedFileEntry[];
}

/**
 * One walk of the cache roots for both artifact kinds. The daily sweep needs
 * renditions and abandoned temps from the same roots, and scanning them in
 * two passes reads every directory twice; the extension sets do not overlap,
 * so partitioning the single walk is exact.
 */
export async function scanSubtitleCacheArtifacts(
	subtitlesRoot: string,
	sidecarDirectories: readonly string[],
	signal?: AbortSignal,
): Promise<SubtitleCacheArtifacts> {
	const files = await scanArtifactRoots(subtitleVttScanRoots(subtitlesRoot, sidecarDirectories), [".vtt", ".tmp"], signal);
	const renditions: ScannedFileEntry[] = [];
	const temporaryFiles: ScannedFileEntry[] = [];
	for (const file of files) {
		const extension = extname(file.filePath).toLowerCase();
		if (extension === ".vtt") {
			renditions.push(file);
		} else if (extension === ".tmp" && ABANDONED_TEMP_NAME.test(basename(file.filePath))) {
			temporaryFiles.push(file);
		}
	}

	return { renditions, temporaryFiles };
}

/**
 * Whether the sidecar folder beside the video holds this rendition. The scan
 * covers the sidecar folders it is handed, built from the indexed media
 * files; a video whose folder was not handed to the scan (no media row yet,
 * or a shorter root list) still needs this one-location probe. The caller
 * passes the already-resolved sidecar location instead of paying to
 * recompute it here.
 */
export async function hasSidecarCachedSubtitleVtt(sidecarLocation: SubtitleVttLocation): Promise<boolean> {
	return isSubpath(sidecarLocation.path, sidecarLocation.root) && (await boundedFileExists(sidecarLocation.path));
}
