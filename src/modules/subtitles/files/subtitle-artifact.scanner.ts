import { join, resolve } from "node:path";
import { directoryExists, type ScannedFileEntry, scanFilesWithStats } from "@/utils/filesystem/directory.utils";
import { fileExists } from "@/utils/filesystem/file.utils";
import { isSubpath } from "@/utils/filesystem/path.utils";
import { SUBTITLE_GLOBAL_DIR, SUBTITLE_SIDECAR_DIR, subtitleVttLocations } from "./subtitle-storage.utils";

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

/** Reads every extracted VTT file under the known cache roots; missing roots are skipped. */
export async function scanSubtitleVttArtifacts(
	subtitlesRoot: string,
	libraryPaths: readonly string[],
	signal?: AbortSignal,
): Promise<ScannedFileEntry[]> {
	const roots = subtitleVttScanRoots(subtitlesRoot, libraryPaths);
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

/** Whether any known cache location already holds the rendition of this subtitle row. */
export async function hasCachedSubtitleVtt(subtitlesRoot: string, subtitleId: string, mediaFilePath?: string | null): Promise<boolean> {
	for (const location of subtitleVttLocations(subtitlesRoot, mediaFilePath, subtitleId)) {
		if (isSubpath(location.path, location.root) && (await fileExists(location.path))) return true;
	}

	return false;
}

/**
 * Whether the sidecar folder beside the video holds this rendition. The scan
 * roots only cover sidecars at a library root, so pre-extraction probes this
 * one location directly for videos in subfolders.
 */
export async function hasSidecarCachedSubtitleVtt(subtitlesRoot: string, subtitleId: string, mediaFilePath: string): Promise<boolean> {
	const locations = subtitleVttLocations(subtitlesRoot, mediaFilePath, subtitleId);
	const sidecar = locations.at(-1);
	if (sidecar === undefined || locations.length < 3) return false;

	return isSubpath(sidecar.path, sidecar.root) && (await fileExists(sidecar.path));
}
