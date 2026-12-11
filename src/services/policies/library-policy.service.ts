import { resolve } from "node:path";
import { serverConfig } from "@/config/server/server.config";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import type { LibraryPathPolicies } from "@/repositories/libraries/reads.reader";
import { isSubpath } from "@/utils/filesystem/path.utils";

const PATTERN_SEPARATOR = /[\n,]/;

/**
 * Longest configured library path wins, then its library, then the server
 * default. `null` at either override level means "inherit".
 */
export async function resolvePathPolicy<T>(
	filePath: string,
	fallback: T,
	pathValue: (entry: LibraryPathPolicies) => T | null | undefined,
	libraryValue: (entry: LibraryPathPolicies) => T | null | undefined,
): Promise<T> {
	const target = resolve(filePath);
	let entries: LibraryPathPolicies[];
	try {
		entries = await librariesRepository.findActiveLibraryPaths();
	} catch {
		// Policy lookup is best-effort: a temporarily unavailable settings table
		// must not stop a scan or an import. The server default applies.
		return fallback;
	}
	let bestLength = -1;
	let best: T | null | undefined;
	let libraryOverride: T | null | undefined;
	for (const entry of entries) {
		const root = resolve(entry.path);
		if (root.length <= bestLength || (target !== root && !isSubpath(target, root))) continue;
		bestLength = root.length;
		best = pathValue(entry);
		libraryOverride = libraryValue(entry);
	}

	return best ?? libraryOverride ?? fallback;
}

type DownloadsPolicy = "inherit" | "enabled" | "disabled";
type MetadataRefreshPolicy = "inherit" | "auto" | "manual" | "never";
type RecognitionStrategy = "inherit" | "auto" | "movies_first" | "series_first" | "name_only";
type ArtworkPolicy = "inherit" | "download" | "local_only" | "none";

/** Read live on every call: the server toggle is a runtime setting, so an import-time snapshot would freeze it. */
function serverDownloadsPolicy(): "enabled" | "disabled" {
	return serverConfig.downloads.enabled ? "enabled" : "disabled";
}

export async function resolveDownloadsPolicy(filePath: string): Promise<"enabled" | "disabled"> {
	const policy = await resolvePathPolicy<DownloadsPolicy>(
		filePath,
		serverDownloadsPolicy(),
		(entry) => entry.downloadsPolicy,
		(entry) => entry.libraryDownloadsPolicy,
	);

	return policy === "inherit" ? serverDownloadsPolicy() : policy;
}

export async function resolveMetadataRefreshPolicy(filePath: string): Promise<"auto" | "manual" | "never"> {
	const policy = await resolvePathPolicy<MetadataRefreshPolicy>(
		filePath,
		"auto",
		(entry) => entry.metadataRefreshPolicy,
		(entry) => entry.libraryMetadataRefreshPolicy,
	);

	return policy === "inherit" ? "auto" : policy;
}

export async function resolveRecognitionStrategy(filePath: string): Promise<"auto" | "movies_first" | "series_first" | "name_only"> {
	const policy = await resolvePathPolicy<RecognitionStrategy>(
		filePath,
		"auto",
		(entry) => entry.recognitionStrategy,
		(entry) => entry.libraryRecognitionStrategy,
	);

	return policy === "inherit" ? "auto" : policy;
}

export async function resolveArtworkPolicy(filePath: string): Promise<"download" | "local_only" | "none"> {
	const policy = await resolvePathPolicy<ArtworkPolicy>(
		filePath,
		"download",
		(entry) => entry.artworkPolicy,
		(entry) => entry.libraryArtworkPolicy,
	);

	return policy === "inherit" ? "download" : policy;
}

export async function resolveScanIgnorePatterns(filePath: string): Promise<string[]> {
	const patterns = await resolvePathPolicy<string | null>(
		filePath,
		serverConfig.media.ignorePatterns.join("\n"),
		(entry) => entry.scanIgnorePatterns,
		(entry) => entry.libraryScanIgnorePatterns,
	);
	if (!patterns) return [];

	return patterns
		.split(PATTERN_SEPARATOR)
		.map((pattern) => pattern.trim())
		.filter((pattern) => pattern.length > 0);
}

export async function resolveScanMaxDepth(filePath: string): Promise<number> {
	return await resolvePathPolicy(
		filePath,
		10,
		(entry) => entry.scanMaxDepth,
		(entry) => entry.libraryScanMaxDepth,
	);
}

export async function resolveNfoLookupDepth(filePath: string): Promise<number> {
	return await resolvePathPolicy(
		filePath,
		3,
		(entry) => entry.nfoLookupDepth,
		(entry) => entry.libraryNfoLookupDepth,
	);
}

export async function resolveNfoCaseInsensitive(filePath: string): Promise<boolean> {
	return await resolvePathPolicy(
		filePath,
		process.platform === "win32" || process.platform === "darwin",
		(entry) => entry.nfoCaseInsensitive,
		(entry) => entry.libraryNfoCaseInsensitive,
	);
}
