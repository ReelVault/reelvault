import { copyFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { file } from "bun";
import {
	computeSubtitlePathKey,
	parseSubtitleManifest,
	resolveSubtitleDirectory,
	SUBTITLE_MANIFEST_FILE,
	type SubtitleManifestRendition,
	serializeSubtitleManifest,
	subtitleVttPathFor,
} from "@/modules/subtitles/files/subtitle-storage.utils";
import { resolveSubtitleStorageMode } from "@/services/subtitles/subtitle-storage.service";
import { createDirectory } from "@/utils/filesystem/directory.utils";
import { fileExists, getFileStats, writeFileIfChanged } from "@/utils/filesystem/file.utils";
import { isSubpath, normalizePath, resolveConfinedRealPath } from "@/utils/filesystem/path.utils";
import { suppressWatcherPath } from "@/utils/filesystem/watcher-write-suppression.utils";

interface AdoptionParams {
	readonly mediaFilePath: string;
	readonly streamIndex: number;
	readonly subtitleId: string;
}

interface SourceStats {
	readonly size: number;
	readonly mtimeMs: number;
}

function manifestMatches(
	manifest: ReturnType<typeof parseSubtitleManifest>,
	params: AdoptionParams,
	source: SourceStats,
	pathKey: string,
): boolean {
	if (!manifest || manifest.pathKey !== pathKey) return false;
	if (normalizePath(resolve(manifest.filePath)) !== normalizePath(resolve(params.mediaFilePath))) return false;

	return manifest.size === source.size && manifest.mtimeMs === source.mtimeMs;
}

/** Reuse a cached rendition after a database reset by writing it under the new subtitle id. */
export async function adoptCachedSubtitleVtt(params: AdoptionParams): Promise<string | undefined> {
	const sourceStats = await getFileStats(params.mediaFilePath);
	if (!sourceStats?.isFile() || sourceStats.size === 0) return undefined;
	const source: SourceStats = { size: sourceStats.size, mtimeMs: sourceStats.mtimeMs };
	const pathKey = computeSubtitlePathKey(params.mediaFilePath);

	for (const mode of ["global", "sidecar"] as const) {
		const directory = resolveSubtitleDirectory(mode, params.mediaFilePath);
		const manifestFile = file(join(directory, SUBTITLE_MANIFEST_FILE));
		if (!(await manifestFile.exists())) continue;
		const manifest = parseSubtitleManifest(await manifestFile.text());
		if (!(manifest && manifestMatches(manifest, params, source, pathKey))) continue;

		const rendition = manifest.renditions.find((item) => item.streamIndex === params.streamIndex);
		if (!rendition) continue;
		const cachedPath = join(directory, rendition.fileName);
		if (!isSubpath(cachedPath, directory)) continue;
		const realCachedPath = await resolveConfinedRealPath(cachedPath, [directory]);
		if (realCachedPath.status !== "confined") continue;

		const destination = subtitleVttPathFor(mode, params.mediaFilePath, params.subtitleId);
		if (await fileExists(destination)) return destination;
		await createDirectory(dirname(destination));
		if (mode === "sidecar") {
			suppressWatcherPath(cachedPath);
			suppressWatcherPath(destination);
		}
		await copyFile(realCachedPath.path, destination);
		return destination;
	}

	return undefined;
}

/** Written after every rendition lands, so an incomplete batch is never adopted. */
export async function writeSubtitleCacheManifest(mediaFilePath: string, renditions: readonly SubtitleManifestRendition[]): Promise<void> {
	const stats = await getFileStats(mediaFilePath);
	const manifest = {
		version: 1 as const,
		pathKey: computeSubtitlePathKey(mediaFilePath),
		filePath: normalizePath(resolve(mediaFilePath)),
		size: stats?.size ?? null,
		mtimeMs: stats?.mtimeMs ?? null,
		renditions,
	};
	const manifestPath = join(
		resolveSubtitleDirectory(await resolveSubtitleStorageMode(mediaFilePath), mediaFilePath),
		SUBTITLE_MANIFEST_FILE,
	);
	suppressWatcherPath(manifestPath);
	await writeFileIfChanged(manifestPath, serializeSubtitleManifest(manifest));
}
