import { copyFile, rename, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { file } from "bun";

import type { SubtitleStorageMode } from "@/config/definitions/streaming.definitions";
import {
	computeSubtitlePathKey,
	parseSubtitleManifest,
	resolveSubtitleDirectory,
	serializeSubtitleManifest,
	SUBTITLE_MANIFEST_FILE,
	type SubtitleManifest,
	type SubtitleManifestRendition,
} from "@/modules/subtitles/files/subtitle-storage.utils";
import { resolveSubtitleStorageMode } from "@/services/subtitles/subtitle-storage.service";
import { PromiseTimeoutError } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createDirectory } from "@/utils/filesystem/directory.utils";
import { boundedFileExists, createTempPath, getFileStats, writeFileIfChanged } from "@/utils/filesystem/file.utils";
import { isSubpath, normalizePath, resolveConfinedRealPath } from "@/utils/filesystem/path.utils";
import { suppressWatcherPath } from "@/utils/filesystem/watcher-write-suppression.utils";
import { withStorageHealth } from "@/utils/storage/storage-health.ports";

interface AdoptionParams {
	readonly mediaFilePath: string;
	readonly streamIndex: number;
	readonly subtitleId: string;
}

export interface SubtitleSourceStats {
	readonly size: number;
	readonly mtimeMs: number;
}

/**
 * Per-file adoption inputs resolved once for a whole extraction batch: the
 * source stat, the path key, both cache directories and the parsed manifests.
 * A later track of the same batch reuses this snapshot instead of re-statting
 * the source and re-reading the manifests.
 */
export interface SubtitleAdoptionContext {
	readonly mediaFilePath: string;
	readonly source: SubtitleSourceStats | undefined;
	readonly pathKey: string;
	readonly directories: Readonly<Record<SubtitleStorageMode, string>>;
	readonly manifests: Readonly<Partial<Record<SubtitleStorageMode, SubtitleManifest>>>;
}

/** Already-resolved identity of one file, threaded into the manifest writer so it does not re-resolve per batch. */
export interface SubtitleManifestContext {
	readonly storageMode?: SubtitleStorageMode | undefined;
	readonly pathKey?: string | undefined;
	readonly source?: SubtitleSourceStats | undefined;
}

const ADOPTION_MODES: readonly SubtitleStorageMode[] = ["global", "sidecar"];

function manifestMatches(
	manifest: ReturnType<typeof parseSubtitleManifest>,
	params: AdoptionParams,
	source: SubtitleSourceStats,
	pathKey: string,
): boolean {
	if (!manifest || manifest.pathKey !== pathKey) return false;
	if (normalizePath(resolve(manifest.filePath)) !== normalizePath(resolve(params.mediaFilePath))) return false;

	return manifest.size === source.size && manifest.mtimeMs === source.mtimeMs;
}

export async function createSubtitleAdoptionContext(mediaFilePath: string): Promise<SubtitleAdoptionContext> {
	const sourceStats = await getFileStats(mediaFilePath);
	const source: SubtitleSourceStats | undefined =
		sourceStats?.isFile() && sourceStats.size > 0 ? { size: sourceStats.size, mtimeMs: sourceStats.mtimeMs } : undefined;
	const pathKey = computeSubtitlePathKey(mediaFilePath);
	const directories: Record<SubtitleStorageMode, string> = {
		global: resolveSubtitleDirectory("global", mediaFilePath, undefined, pathKey),
		sidecar: resolveSubtitleDirectory("sidecar", mediaFilePath),
	};
	const manifests: Partial<Record<SubtitleStorageMode, SubtitleManifest>> = {};

	if (source) {
		for (const mode of ADOPTION_MODES) {
			// Bounded stat and read: a cache directory on a dead mount must not
			// hang the extraction slot. `storage.unavailable` from a degraded
			// root propagates like the source stat above; a missing manifest, a
			// timeout or a file that vanished mid-read skips this mode.
			const manifestPath = join(directories[mode], SUBTITLE_MANIFEST_FILE);
			const stats = await getFileStats(manifestPath);
			if (!stats?.isFile()) continue;

			let text: string;
			try {
				text = await withStorageHealth(manifestPath, (target) => file(target).text(), { label: `read ${manifestPath}` });
			} catch (error) {
				if (error instanceof DomainError && error.code === "storage.unavailable") throw error;
				continue;
			}
			const manifest = parseSubtitleManifest(text);
			if (manifest) manifests[mode] = manifest;
		}
	}

	return { mediaFilePath, source, pathKey, directories, manifests };
}

/** Reuse a cached rendition after a database reset by writing it under the new subtitle id. */
export async function adoptCachedSubtitleVtt(params: AdoptionParams): Promise<string | undefined> {
	const context = await createSubtitleAdoptionContext(params.mediaFilePath);

	return await adoptCachedSubtitleVttFromContext(context, params);
}

/**
 * Copies a cached rendition within the storage deadline, like the manifest
 * read above: a cache directory on a dead mount must not hang the extraction
 * slot. The copy lands in a temporary sibling and is renamed over the
 * destination only once complete, so an abandoned copy can never leave a
 * partial file at the destination for the next adoption to return as a
 * finished rendition. The callbacks ignore the probe target and always run
 * on the real paths, so a recovery probe never aims the copy, the rename or
 * the cleanup at the mount root (the repeat copy-and-rename after a
 * successful probe rewrites the same bytes).
 * False means adoption is skipped for this track; other failures propagate.
 */
async function copyRenditionBounded(sourcePath: string, destination: string): Promise<boolean> {
	const temporaryPath = createTempPath(destination);
	try {
		await withStorageHealth(
			destination,
			async () => {
				// awaits: sequential — the rename publishes the rendition only once this copy is complete
				await copyFile(sourcePath, temporaryPath);
				await rename(temporaryPath, destination);
			},
			{ label: `copy ${destination}` },
		);

		return true;
	} catch (error) {
		// Remove the unpublished temp copy best-effort (itself bounded, so a dead
		// mount cannot wedge the cleanup either), as moveArtifact does. A failed
		// cleanup only leaves the temp file behind, which adoption never returns:
		// the destination appears solely through the rename of a complete copy.
		try {
			await withStorageHealth(destination, () => unlink(temporaryPath), { label: `remove partial ${destination}` });
		} catch {
			// Best-effort: see above — the destination itself was never touched.
		}
		if (error instanceof PromiseTimeoutError || (error instanceof DomainError && error.code === "storage.unavailable")) return false;
		throw error;
	}
}

export async function adoptCachedSubtitleVttFromContext(
	context: SubtitleAdoptionContext,
	params: AdoptionParams,
): Promise<string | undefined> {
	if (!context.source) return undefined;

	for (const mode of ADOPTION_MODES) {
		const manifest = context.manifests[mode];
		if (!(manifest && manifestMatches(manifest, params, context.source, context.pathKey))) continue;

		const rendition = manifest.renditions.find((item) => item.streamIndex === params.streamIndex);
		if (!rendition) continue;
		const directory = context.directories[mode];
		const cachedPath = join(directory, rendition.fileName);
		if (!isSubpath(cachedPath, directory)) continue;
		const realCachedPath = await resolveConfinedRealPath(cachedPath, [directory]);
		if (realCachedPath.status !== "confined") continue;

		const destination = join(directory, `${params.subtitleId}.vtt`);
		if (await boundedFileExists(destination)) return destination;
		await createDirectory(dirname(destination));
		if (mode === "sidecar") {
			suppressWatcherPath(cachedPath);
			suppressWatcherPath(destination);
		}
		if (!(await copyRenditionBounded(realCachedPath.path, destination))) return undefined;

		return destination;
	}

	return undefined;
}

/** Written after every rendition lands, so an incomplete batch is never adopted. */
export async function writeSubtitleCacheManifest(
	mediaFilePath: string,
	renditions: readonly SubtitleManifestRendition[],
	context?: SubtitleManifestContext,
): Promise<void> {
	let stats: Awaited<ReturnType<typeof getFileStats>> | undefined;
	if (context?.source) {
		stats = undefined;
	} else {
		stats = await getFileStats(mediaFilePath);
	}
	const pathKey = context?.pathKey ?? computeSubtitlePathKey(mediaFilePath);
	const manifest = {
		version: 1 as const,
		pathKey,
		filePath: normalizePath(resolve(mediaFilePath)),
		size: context?.source?.size ?? stats?.size ?? null,
		mtimeMs: context?.source?.mtimeMs ?? stats?.mtimeMs ?? null,
		renditions,
	};
	const mode = context?.storageMode ?? (await resolveSubtitleStorageMode(mediaFilePath));
	const manifestPath = join(resolveSubtitleDirectory(mode, mediaFilePath, undefined, pathKey), SUBTITLE_MANIFEST_FILE);
	suppressWatcherPath(manifestPath);
	await writeFileIfChanged(manifestPath, serializeSubtitleManifest(manifest));
}
