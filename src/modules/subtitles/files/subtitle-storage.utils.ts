import { createHash } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";

import type { SubtitleStorageMode } from "@/config/definitions/streaming.definitions";
import { serverConfig } from "@/config/server/server.config";
import { safeParseJson } from "@/utils/text/json.utils";
import { isNullableNumber, isRecord } from "@/utils/types/type.utils";

import { subtitleVttPath } from "./subtitle-path.utils";

export const SUBTITLE_SIDECAR_DIR = ".reelvault-subtitles";
export const SUBTITLE_MANIFEST_FILE = "manifest.json";
export const SUBTITLE_GLOBAL_DIR = "by-path";

const GLOBAL_PREFIX = SUBTITLE_GLOBAL_DIR;
const MANIFEST_VERSION = 1;

export interface SubtitleVttLocation {
	readonly path: string;
	/** The directory the path must stay inside before it can be deleted. */
	readonly root: string;
}

/** Every cache location of one rendition, plus the sidecar-folder one the scans cannot always cover. */
export interface ResolvedSubtitleVttLocations {
	readonly locations: SubtitleVttLocation[];
	readonly sidecar: SubtitleVttLocation | undefined;
}

/** Per-video location resolver: the path-key hash and directories are resolved once, not per rendition. */
export interface SubtitleVttLocationResolver {
	locationsFor: (subtitleId: string) => ResolvedSubtitleVttLocations;
}

export interface SubtitleManifestRendition {
	readonly subtitleId: string;
	readonly streamIndex: number;
	readonly fileName: string;
}

export interface SubtitleManifest {
	readonly version: 1;
	readonly pathKey: string;
	readonly filePath: string;
	readonly size: number | null;
	readonly mtimeMs: number | null;
	readonly renditions: readonly SubtitleManifestRendition[];
}

/** Identity of the video the renditions were extracted from, independent of database ids. */
export function computeSubtitlePathKey(filePath: string): string {
	return createHash("sha256").update(resolve(filePath)).digest("hex");
}

/**
 * Directory holding one video's extracted WebVTT renditions and its manifest.
 * The sidecar mode never hashes, and a caller that already computed the path
 * key passes it instead of paying for the hash again.
 * Invariant: `pathKey` must be the key of `filePath` (both derived from the same
 * path) - a mismatched key silently targets another video's directory.
 */
export function resolveSubtitleDirectory(
	mode: SubtitleStorageMode,
	filePath: string,
	globalRoot: string = serverConfig.paths.subtitles,
	pathKey?: string,
): string {
	if (mode === "sidecar") return subtitleSidecarDirectory(filePath);

	const key = pathKey ?? computeSubtitlePathKey(filePath);
	return join(globalRoot, GLOBAL_PREFIX, key.slice(0, 2), key);
}

/** The sidecar cache folder of the directory that holds this video. */
export function subtitleSidecarDirectory(mediaFilePath: string): string {
	return join(dirname(resolve(mediaFilePath)), SUBTITLE_SIDECAR_DIR);
}

/** Path of one extracted rendition. The subtitle id is part of the file name. */
export function subtitleVttPathFor(
	mode: SubtitleStorageMode,
	mediaFilePath: string,
	subtitleId: string,
	globalRoot: string = serverConfig.paths.subtitles,
): string {
	return join(resolveSubtitleDirectory(mode, mediaFilePath, globalRoot), `${subtitleId}.vtt`);
}

/**
 * Resolves every cache location of one video's renditions. The legacy flat
 * file, the central path-keyed tree and the sidecar folder are derived from
 * directories resolved once here, so a pass over many tracks of one file
 * hashes its path once instead of per track.
 */
export function createSubtitleVttLocationResolver(subtitlesRoot: string, mediaFilePath: string): SubtitleVttLocationResolver {
	const pathKey = computeSubtitlePathKey(mediaFilePath);
	const globalDirectory = join(subtitlesRoot, GLOBAL_PREFIX, pathKey.slice(0, 2), pathKey);
	const globalRoot = join(subtitlesRoot, GLOBAL_PREFIX);
	const sidecarDirectory = subtitleSidecarDirectory(mediaFilePath);

	return {
		locationsFor: (subtitleId) => {
			const fileName = `${subtitleId}.vtt`;
			const sidecar: SubtitleVttLocation = { path: join(sidecarDirectory, fileName), root: sidecarDirectory };
			const locations: SubtitleVttLocation[] = [
				{ path: subtitleVttPath(subtitlesRoot, subtitleId), root: subtitlesRoot },
				{ path: join(globalDirectory, fileName), root: globalRoot },
				sidecar,
			];

			return { locations, sidecar };
		},
	};
}

/**
 * Every place a subtitle's extracted rendition may live: the legacy flat file,
 * the central path-keyed tree and the sidecar folder of its video. A storage
 * mode change leaves the older copies behind, so cleanup must know all three.
 */
export function subtitleVttLocations(
	subtitlesRoot: string,
	mediaFilePath: string | null | undefined,
	subtitleId: string,
): SubtitleVttLocation[] {
	const locations: SubtitleVttLocation[] = [{ path: subtitleVttPath(subtitlesRoot, subtitleId), root: subtitlesRoot }];
	if (!mediaFilePath) return locations;

	return createSubtitleVttLocationResolver(subtitlesRoot, mediaFilePath).locationsFor(subtitleId).locations;
}

export function serializeSubtitleManifest(manifest: SubtitleManifest): string {
	return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** A rendition is stored directly in its cache directory, never at a path a manifest chooses. */
function isFlatFileName(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value !== "." &&
		value !== ".." &&
		basename(value) === value &&
		!value.includes("/") &&
		!value.includes("\\") &&
		!value.includes("..") &&
		!value.includes("\0")
	);
}

/** Reads an untrusted on-disk manifest; anything malformed is treated as absent. */
export function parseSubtitleManifest(raw: string): SubtitleManifest | undefined {
	const decoded = safeParseJson(raw);
	if (!isRecord(decoded) || decoded.version !== MANIFEST_VERSION) return undefined;
	if (typeof decoded.pathKey !== "string" || typeof decoded.filePath !== "string") return undefined;
	if (!(isNullableNumber(decoded.size) && isNullableNumber(decoded.mtimeMs))) return undefined;
	if (!Array.isArray(decoded.renditions)) return undefined;

	const renditions: SubtitleManifestRendition[] = [];
	for (const entry of decoded.renditions) {
		if (!isRecord(entry)) return undefined;
		if (typeof entry.subtitleId !== "string" || !isFlatFileName(entry.fileName)) return undefined;
		if (typeof entry.streamIndex !== "number" || !Number.isInteger(entry.streamIndex)) return undefined;
		renditions.push({ subtitleId: entry.subtitleId, streamIndex: entry.streamIndex, fileName: entry.fileName });
	}

	return {
		version: MANIFEST_VERSION,
		pathKey: decoded.pathKey,
		filePath: decoded.filePath,
		size: decoded.size,
		mtimeMs: decoded.mtimeMs,
		renditions,
	};
}
