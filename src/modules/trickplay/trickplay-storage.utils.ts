import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";

import type { TrickplayStorageMode } from "@/config/definitions/trickplay.definitions";
import { serverConfig } from "@/config/server/server.config";
import { DomainError } from "@/utils/errors/domain.errors";
import { isSubpath, normalizePath } from "@/utils/filesystem/path.utils";
import { safeParseJson } from "@/utils/text/json.utils";
import { isNullableNumber, isRecord } from "@/utils/types/type.utils";

export const TRICKPLAY_SIDECAR_DIR = ".reelvault-trickplay";
/** The shared name used before manifests were per video; sidecar folders holding several videos overwrote each other's. */
export const TRICKPLAY_MANIFEST_FILE = "manifest.json";

const GLOBAL_PREFIX = "trickplay/global/";
const SIDECAR_PREFIX = "trickplay/sidecar/";
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const BUCKET_PATTERN = /^[0-9a-f]{2}$/;
const PATH_KEY_PATTERN = /^[0-9a-f]{64}$/;
export const MANIFEST_VERSION = 1;

export interface TrickplayManifestArtifact {
	readonly id: string;
	readonly contentType: "image/webp" | "text/vtt";
	readonly storageKey: string;
}

/**
 * The manifest travels with the sprites, so a fresh database can adopt the
 * previews instead of running ffmpeg again. Its artifact ids are the ids in the
 * cue track's URLs, which keeps those URLs valid after adoption.
 */
export interface TrickplayManifest {
	readonly version: 1;
	readonly pathKey: string;
	readonly filePath: string;
	readonly size: number | null;
	readonly mtimeMs: number | null;
	readonly frames: number;
	readonly sprites: number;
	readonly artifacts: readonly TrickplayManifestArtifact[];
}

const MANIFEST_NAME_PATTERN = /^manifest\.[0-9a-f]{64}\.json$/;

/** One manifest per video: a sidecar directory is shared by every video in the folder, so the name carries the path key. */
export function trickplayManifestFileName(pathKey: string): string {
	return `manifest.${pathKey}.json`;
}

/** Whether a directory entry is a trickplay manifest, current or legacy. */
export function isTrickplayManifestFileName(name: string): boolean {
	return name === TRICKPLAY_MANIFEST_FILE || MANIFEST_NAME_PATTERN.test(name);
}

/** Identity of the video file, independent of the database row that points at it. */
export function computeTrickplayPathKey(filePath: string): string {
	return createHash("sha256")
		.update(normalizePath(resolve(filePath)))
		.digest("hex");
}

function encodeSidecarDir(dir: string): string {
	return Buffer.from(resolve(dir)).toString("base64url");
}

function decodeSidecarDir(encoded: string): string {
	if (!BASE64URL_PATTERN.test(encoded)) {
		throw new DomainError("internal", "Invalid trickplay sidecar storage key", { code: "artifact.invalid_storage_key" });
	}
	const decoded = Buffer.from(encoded, "base64url").toString("utf8");
	if (!isAbsolute(decoded)) {
		throw new DomainError("internal", "Invalid trickplay sidecar storage key", { code: "artifact.invalid_storage_key" });
	}

	return decoded;
}

function assertArtifactId(id: string): void {
	if (!id || id.includes("/") || id.includes("\\") || id.includes("..") || id.includes("\0")) {
		throw new DomainError("internal", "Invalid trickplay artifact storage key", { code: "artifact.invalid_storage_key" });
	}
}

/** The directory holding one generation's sprites, cue track and manifest. */
export function resolveTrickplayDirectory(mode: TrickplayStorageMode, filePath: string, pathKey: string): string {
	if (mode === "sidecar") return join(dirname(resolve(filePath)), TRICKPLAY_SIDECAR_DIR);

	return join(serverConfig.paths.artifacts, "trickplay", pathKey.slice(0, 2), pathKey);
}

/** A storage key that survives a database reset because it names the video, not the row. */
export function createTrickplayStorageKey(mode: TrickplayStorageMode, filePath: string, pathKey: string, artifactId: string): string {
	assertArtifactId(artifactId);
	if (mode === "sidecar") {
		return `${SIDECAR_PREFIX}${encodeSidecarDir(join(dirname(resolve(filePath)), TRICKPLAY_SIDECAR_DIR))}/${artifactId}`;
	}

	return `${GLOBAL_PREFIX}${pathKey.slice(0, 2)}/${pathKey}/${artifactId}`;
}

function parsePathKeyFromGlobalKey(storageKey: string): { bucket: string; pathKey: string; artifactId: string } | undefined {
	const remainder = storageKey.slice(GLOBAL_PREFIX.length);
	const [bucket, pathKey, artifactId, ...extra] = remainder.split("/");
	if (!(bucket && BUCKET_PATTERN.test(bucket) && pathKey && PATH_KEY_PATTERN.test(pathKey) && artifactId)) return undefined;
	if (extra.length > 0) return undefined;

	return { bucket, pathKey, artifactId };
}

function parseSidecarKey(storageKey: string): { dir: string; artifactId: string } | undefined {
	const remainder = storageKey.slice(SIDECAR_PREFIX.length);
	const [encoded, artifactId, ...extra] = remainder.split("/");
	if (!(encoded && artifactId) || extra.length > 0) return undefined;

	return { dir: decodeSidecarDir(encoded), artifactId };
}

/** Whether writing or deleting this key touches a library path the watcher covers. */
export function isSidecarStorageKey(storageKey: string): boolean {
	return storageKey.startsWith(SIDECAR_PREFIX);
}

/**
 * Whether the key names a file in the path-keyed layout, whose directory is derived from the video path.
 * A key written before that layout (`<uuid>/<uuid>` under the artifacts root) is readable where it is,
 * but no video path can ever make its directory the one a manifest belongs in.
 */
export function isPathKeyedTrickplayStorageKey(storageKey: string): boolean {
	return storageKey.startsWith(GLOBAL_PREFIX) || storageKey.startsWith(SIDECAR_PREFIX);
}

/** The single place that maps a stored artifact key to a file, for all storage modes. */
export function resolveArtifactPath(storageKey: string): string {
	if (storageKey.startsWith(GLOBAL_PREFIX)) {
		const parsed = parsePathKeyFromGlobalKey(storageKey);
		if (!parsed) {
			throw new DomainError("internal", "Invalid trickplay artifact storage key", { code: "artifact.invalid_storage_key" });
		}
		assertArtifactId(parsed.artifactId);

		return join(serverConfig.paths.artifacts, "trickplay", parsed.bucket, parsed.pathKey, parsed.artifactId);
	}
	if (storageKey.startsWith(SIDECAR_PREFIX)) {
		const parsed = parseSidecarKey(storageKey);
		if (!parsed) {
			throw new DomainError("internal", "Invalid trickplay artifact storage key", { code: "artifact.invalid_storage_key" });
		}
		assertArtifactId(parsed.artifactId);

		return join(parsed.dir, parsed.artifactId);
	}

	// Rows written before the path-keyed layout stay readable where they are.
	const legacyPath = resolve(join(serverConfig.paths.artifacts, storageKey));
	if (!isSubpath(legacyPath, serverConfig.paths.artifacts)) {
		throw new DomainError("internal", "Invalid trickplay artifact storage key", { code: "artifact.invalid_storage_key" });
	}

	return legacyPath;
}

export function serializeTrickplayManifest(manifest: TrickplayManifest): string {
	return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** The content types a preview generation stores; anything else cannot be adopted. */
export function toTrickplayManifestContentType(value: string): TrickplayManifestArtifact["contentType"] {
	if (value === "image/webp" || value === "text/vtt") return value;

	throw new DomainError("validation", "Trickplay artifact content type cannot be adopted", {
		code: "trickplay.migration_unsupported_content_type",
	});
}

function isContentType(value: unknown): value is TrickplayManifestArtifact["contentType"] {
	return value === "image/webp" || value === "text/vtt";
}

/** Reads an untrusted on-disk manifest; anything malformed is treated as absent. */
export function parseTrickplayManifest(raw: string): TrickplayManifest | undefined {
	const decoded = safeParseJson(raw);
	if (!isRecord(decoded) || decoded.version !== MANIFEST_VERSION) return undefined;
	if (typeof decoded.pathKey !== "string" || typeof decoded.filePath !== "string") return undefined;
	if (!(isNullableNumber(decoded.size) && isNullableNumber(decoded.mtimeMs))) return undefined;
	if (typeof decoded.frames !== "number" || typeof decoded.sprites !== "number") return undefined;
	if (!Array.isArray(decoded.artifacts) || decoded.artifacts.length === 0) return undefined;

	const artifacts: TrickplayManifestArtifact[] = [];
	for (const entry of decoded.artifacts) {
		if (!isRecord(entry)) return undefined;
		if (typeof entry.id !== "string" || typeof entry.storageKey !== "string" || !isContentType(entry.contentType)) return undefined;
		artifacts.push({ id: entry.id, contentType: entry.contentType, storageKey: entry.storageKey });
	}

	return {
		version: MANIFEST_VERSION,
		pathKey: decoded.pathKey,
		filePath: decoded.filePath,
		size: decoded.size,
		mtimeMs: decoded.mtimeMs,
		frames: decoded.frames,
		sprites: decoded.sprites,
		artifacts,
	};
}
