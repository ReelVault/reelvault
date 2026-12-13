import { join, resolve } from "node:path";
import { directoryExists, type ScannedFileEntry, scanFilesWithStats } from "@/utils/filesystem/directory.utils";
import { boundedFileExists } from "@/utils/filesystem/file.utils";
import { isSubpath } from "@/utils/filesystem/path.utils";
import { SUBTITLE_GLOBAL_DIR, SUBTITLE_SIDECAR_DIR, type SubtitleVttLocation, subtitleVttLocations } from "./subtitle-storage.utils";

interface SubtitleVttScanRoot {
	readonly root: string;
	readonly maxDepth: number;
}

/**
 * The bounded roots an extracted rendition can live under. The central tree is
 * three levels deep (`<2>/<sha256>/<id>.vtt`); the legacy flat files and the
 * sidecar folders are one level deep. Uploaded subtitles under their own tree
 * are deliberately not scanned — they are referenced by a row's source path.
 */
function subtitleVttScanRoots(subtitlesRoot: string, libraryPaths: readonly string[]): SubtitleVttScanRoot[] {
	return [
		{ root: subtitlesRoot, maxDepth: 1 },
		{ root: join(subtitlesRoot, SUBTITLE_GLOBAL_DIR), maxDepth: 3 },
		...libraryPaths.map((libraryPath) => ({ root: join(resolve(libraryPath), SUBTITLE_SIDECAR_DIR), maxDepth: 1 })),
	];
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
	libraryPaths: readonly string[],
	signal?: AbortSignal,
	maxBytes?: number,
): Promise<ScannedFileEntry[]> {
	const roots = subtitleVttScanRoots(subtitlesRoot, libraryPaths);
	if (maxBytes === undefined) {
		const scans = await Promise.all(
			roots.map(async ({ root, maxDepth }) => {
				if (!(await directoryExists(root))) return [];

				return await scanFilesWithStats(root, [".vtt"], maxDepth, signal);
			}),
		);
		const byPath = new Map<string, ScannedFileEntry>();
		for (const scan of scans) {
			for (const file of scan) byPath.set(file.filePath, file);
		}

		return [...byPath.values()];
	}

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

/** Whether any known cache location already holds the rendition of this subtitle row. */
export async function hasCachedSubtitleVtt(subtitlesRoot: string, subtitleId: string, mediaFilePath?: string | null): Promise<boolean> {
	for (const location of subtitleVttLocations(subtitlesRoot, mediaFilePath, subtitleId)) {
		if (isSubpath(location.path, location.root) && (await boundedFileExists(location.path))) return true;
	}

	return false;
}

/**
 * Whether the sidecar folder beside the video holds this rendition. The scan
 * roots only cover sidecars at a library root, so pre-extraction probes this
 * one location directly for videos in subfolders. The caller passes the
 * already-resolved sidecar location instead of paying to recompute it here.
 */
export async function hasSidecarCachedSubtitleVtt(sidecarLocation: SubtitleVttLocation): Promise<boolean> {
	return isSubpath(sidecarLocation.path, sidecarLocation.root) && (await boundedFileExists(sidecarLocation.path));
}
