import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import type { SubtitleStorageMode } from "@/config/definitions/streaming.definitions";
import { serverConfig } from "@/config/server/server.config";

export const SUBTITLE_SIDECAR_DIR = ".reelvault-subtitles";
export const SUBTITLE_MANIFEST_FILE = "manifest.json";

const GLOBAL_PREFIX = "by-path";
const MANIFEST_VERSION = 1;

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
export function resolveSubtitleDirectory(mode: SubtitleStorageMode, filePath: string): string {
	const pathKey = computeSubtitlePathKey(filePath);
	if (mode === "sidecar") return join(dirname(resolve(filePath)), SUBTITLE_SIDECAR_DIR);

	return join(serverConfig.paths.subtitles, GLOBAL_PREFIX, pathKey.slice(0, 2), pathKey);
}

/** Path of one extracted rendition. The subtitle id is part of the file name. */
export function subtitleVttPathFor(mode: SubtitleStorageMode, mediaFilePath: string, subtitleId: string): string {
	return join(resolveSubtitleDirectory(mode, mediaFilePath), `${subtitleId}.vtt`);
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
		if (typeof entry.subtitleId !== "string" || typeof entry.fileName !== "string") return undefined;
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
