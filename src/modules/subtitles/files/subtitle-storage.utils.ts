import { createHash } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import type { SubtitleStorageMode } from "@/config/definitions/streaming.definitions";
import { serverConfig } from "@/config/server/server.config";
import { subtitleVttPath } from "./subtitle-path.utils";

export const SUBTITLE_SIDECAR_DIR = ".reelvault-subtitles";
export const SUBTITLE_MANIFEST_FILE = "manifest.json";
export const SUBTITLE_GLOBAL_DIR = "by-path";

const GLOBAL_PREFIX = SUBTITLE_GLOBAL_DIR;
const MANIFEST_VERSION = 1;

interface SubtitleVttLocation {
	readonly path: string;
	/** The directory the path must stay inside before it can be deleted. */
	readonly root: string;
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

/** Directory holding one video's extracted WebVTT renditions and its manifest. */
export function resolveSubtitleDirectory(
	mode: SubtitleStorageMode,
	filePath: string,
	globalRoot: string = serverConfig.paths.subtitles,
): string {
	const pathKey = computeSubtitlePathKey(filePath);
	if (mode === "sidecar") return subtitleSidecarDirectory(filePath);

	return join(globalRoot, GLOBAL_PREFIX, pathKey.slice(0, 2), pathKey);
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

	locations.push({
		path: subtitleVttPathFor("global", mediaFilePath, subtitleId, subtitlesRoot),
		root: join(subtitlesRoot, GLOBAL_PREFIX),
	});
	locations.push({
		path: subtitleVttPathFor("sidecar", mediaFilePath, subtitleId),
		root: subtitleSidecarDirectory(mediaFilePath),
	});

	return locations;
}

export function serializeSubtitleManifest(manifest: SubtitleManifest): string {
	return `${JSON.stringify(manifest, null, 2)}\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNullableNumber(value: unknown): value is number | null {
	return value === null || (typeof value === "number" && Number.isFinite(value));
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
	let decoded: unknown;
	try {
		decoded = JSON.parse(raw);
	} catch {
		return undefined;
	}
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
