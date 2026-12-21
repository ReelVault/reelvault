import { createHash } from "node:crypto";
import { basename, join, resolve } from "node:path";

import { file } from "bun";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { listDirectoryEntries } from "@/utils/filesystem/directory.utils";
import { writeFileIfChanged } from "@/utils/filesystem/file.utils";
import { normalizePath } from "@/utils/filesystem/path.utils";
import { safeParseJson } from "@/utils/text/json.utils";
import { isNullableNumber, isRecord } from "@/utils/types/type.utils";

export const DOWNLOAD_BY_PATH_DIRECTORY = "by-path";
export const DOWNLOAD_MANIFEST_FILE = "manifest.json";

const MANIFEST_VERSION = 1;
const BUCKET_REGEX = /^[0-9a-f]{2}$/;
const PATH_KEY_REGEX = /^[0-9a-f]{64}$/;
const QUALITY_DIRECTORY_REGEX = /^[a-z0-9-]+$/;

/**
 * The identity that travels with a download artifact, so a fresh database can
 * find the MP4 on disk again. The optional profile id is information for the
 * operator: it never grants ownership, which an administrator must supply when
 * adopting the artifact.
 */
export interface DownloadManifest {
	readonly version: 1;
	readonly pathKey: string;
	readonly filePath: string;
	readonly sourceSize: number | null;
	readonly sourceMtimeMs: number | null;
	readonly quality: string;
	readonly fileName: string;
	readonly profileId?: string | undefined;
}

/**
 * Whether a source still matches the size and mtime an artifact was built
 * from. A field either side does not know cannot prove a change, so it is
 * skipped; mtimes compare floored to whole milliseconds, as the scanner
 * stores them.
 */
export function downloadManifestMatchesSource(
	manifest: Pick<DownloadManifest, "sourceMtimeMs" | "sourceSize">,
	current: { readonly size: number | null; readonly sourceMtimeMs: number | null },
): boolean {
	if (manifest.sourceSize !== null && current.size !== null && manifest.sourceSize !== current.size) return false;
	if (
		manifest.sourceMtimeMs !== null &&
		current.sourceMtimeMs !== null &&
		Math.floor(manifest.sourceMtimeMs) !== Math.floor(current.sourceMtimeMs)
	) {
		return false;
	}

	return true;
}

/** Identity of the source file and quality, independent of any database row. */
export function computeDownloadPathKey(filePath: string, quality: string): string {
	return createHash("sha256")
		.update(`${normalizePath(resolve(filePath))}${quality}`)
		.digest("hex");
}

/** Bounded, path-keyed storage directory of a new download. */
export function downloadDirectoryForPath(filePath: string, quality: string): string {
	const pathKey = computeDownloadPathKey(filePath, quality);
	return join(serverConfig.paths.downloads, DOWNLOAD_BY_PATH_DIRECTORY, pathKey.slice(0, 2), pathKey, quality);
}

export function downloadManifestPath(directory: string): string {
	return join(directory, DOWNLOAD_MANIFEST_FILE);
}

export function serializeDownloadManifest(manifest: DownloadManifest): string {
	return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** Reads untrusted manifest bytes; anything malformed is treated as absent. */
export function parseDownloadManifest(raw: string): DownloadManifest | undefined {
	const decoded = safeParseJson(raw);
	if (!isRecord(decoded) || decoded.version !== MANIFEST_VERSION) return undefined;
	if (typeof decoded.pathKey !== "string" || !decoded.pathKey) return undefined;
	if (typeof decoded.filePath !== "string" || !decoded.filePath) return undefined;
	if (!(isNullableNumber(decoded.sourceSize) && isNullableNumber(decoded.sourceMtimeMs))) return undefined;
	if (typeof decoded.quality !== "string" || !QUALITY_DIRECTORY_REGEX.test(decoded.quality)) return undefined;
	if (
		typeof decoded.fileName !== "string" ||
		!decoded.fileName ||
		decoded.fileName.includes("/") ||
		decoded.fileName.includes("\\") ||
		decoded.fileName.includes("..")
	) {
		return undefined;
	}

	return {
		version: MANIFEST_VERSION,
		pathKey: decoded.pathKey,
		filePath: decoded.filePath,
		sourceSize: decoded.sourceSize,
		sourceMtimeMs: decoded.sourceMtimeMs,
		quality: decoded.quality,
		fileName: decoded.fileName,
		...(typeof decoded.profileId === "string" ? { profileId: decoded.profileId } : {}),
	};
}

/** A manifest that is missing or unreadable is never treated as adoptable. */
export async function readDownloadManifest(directory: string): Promise<DownloadManifest | undefined> {
	try {
		const handle = file(downloadManifestPath(directory));
		if (!(await handle.exists())) return undefined;

		return parseDownloadManifest(await handle.text());
	} catch {
		return undefined;
	}
}

export interface DownloadManifestWriteParams {
	readonly directory: string;
	readonly pathKey: string;
	readonly filePath: string;
	readonly sourceSize: number | null;
	readonly sourceMtimeMs: number | null;
	readonly quality: string;
	readonly fileName: string;
	readonly profileId?: string | undefined;
}

/** Written only after the MP4 and its completed row exist, so partial runs cannot be adopted. */
export async function writeDownloadManifest(params: DownloadManifestWriteParams): Promise<void> {
	const manifest: DownloadManifest = {
		version: MANIFEST_VERSION,
		pathKey: params.pathKey,
		filePath: normalizePath(resolve(params.filePath)),
		sourceSize: params.sourceSize,
		sourceMtimeMs: params.sourceMtimeMs,
		quality: params.quality,
		fileName: params.fileName,
		...(params.profileId ? { profileId: params.profileId } : {}),
	};
	await writeFileIfChanged(downloadManifestPath(params.directory), serializeDownloadManifest(manifest), { durable: true });
}

async function listMatchingDirectories(parent: string, pattern: RegExp): Promise<string[]> {
	const entries = await listDirectoryEntries(parent);
	if (!entries) return [];

	return entries.filter((entry) => entry.isDirectory && pattern.test(entry.name)).map((entry) => join(parent, entry.name));
}

/** One artifact directory in the by-path tree: its identity is the directory naming itself. */
export interface DownloadByPathDirectory {
	readonly directory: string;
	readonly bucket: string;
	readonly pathKey: string;
	readonly quality: string;
}

async function listByPathDirectories(): Promise<DownloadByPathDirectory[]> {
	const root = join(serverConfig.paths.downloads, DOWNLOAD_BY_PATH_DIRECTORY);
	const ioConcurrency = systemResourcesService.getIoConcurrency();
	const buckets = await listMatchingDirectories(root, BUCKET_REGEX);
	const keyLists = await mapConcurrent(buckets, ioConcurrency, (bucket) => listMatchingDirectories(bucket, PATH_KEY_REGEX));
	const keys = buckets.flatMap((bucket, index) => (keyLists[index] ?? []).map((key) => ({ bucket, key })));
	const qualityLists = await mapConcurrent(keys, ioConcurrency, (entry) => listMatchingDirectories(entry.key, QUALITY_DIRECTORY_REGEX));

	return keys.flatMap((entry, index) =>
		(qualityLists[index] ?? []).map((quality) => ({
			directory: quality,
			bucket: basename(entry.bucket),
			pathKey: basename(entry.key),
			quality: basename(quality),
		})),
	);
}

/**
 * Every well-formed by-path artifact directory, manifest or not. A directory
 * whose bucket is not the first two characters of its path key was never
 * produced by `downloadDirectoryForPath`, so it is not listed: callers that
 * delete must never mistake foreign or malformed entries for artifacts.
 */
export async function listDownloadByPathDirectories(): Promise<DownloadByPathDirectory[]> {
	const directories = await listByPathDirectories();

	return directories.filter((entry) => entry.bucket === entry.pathKey.slice(0, 2));
}

/** Every path-keyed directory that carries a manifest file, two bucket levels down at most. */
export async function listDownloadManifestDirectories(): Promise<string[]> {
	const directories = await listByPathDirectories();
	const present = await mapConcurrent(directories, systemResourcesService.getIoConcurrency(), (entry) =>
		file(downloadManifestPath(entry.directory)).exists(),
	);

	return directories.flatMap((entry, index) => (present[index] ? [entry.directory] : []));
}
