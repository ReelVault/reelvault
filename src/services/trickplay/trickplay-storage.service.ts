import { resolve } from "node:path";
import type { TrickplayStorageMode } from "@/config/definitions/trickplay.definitions";
import { serverConfig } from "@/config/server/server.config";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { longestMatchingRootIndex } from "@/utils/filesystem/path.utils";
import type { LocalLibraryWithRelations } from "@/utils/media/library.types";

type LibraryPath = LocalLibraryWithRelations["paths"][number];

/**
 * The longest library path containing the video wins, then the library, then
 * the server default. `null` at either override level means "inherit".
 */
async function resolveTrickplayOverride<T>(
	libraryId: string,
	filePath: string,
	fallback: T,
	libraryOverride: (library: LocalLibraryWithRelations) => T | null | undefined,
	pathOverride: (libraryPath: LibraryPath) => T | null | undefined,
): Promise<T> {
	if (!libraryId) return fallback;

	// Only the paths and the library/path modes are read below; the stats
	// aggregates (a full file scan on a cold cache for multi-path libraries)
	// would be discarded, so skip them.
	const library = await librariesRepository.findWithPaths(libraryId, undefined, { skipStats: true });
	if (!library) return fallback;

	const index = longestMatchingRootIndex(
		library.paths.map((libraryPath) => resolve(libraryPath.path)),
		resolve(filePath),
	);
	const matched = index === undefined ? undefined : library.paths[index];
	const best = matched ? pathOverride(matched) : undefined;

	return best ?? libraryOverride(library) ?? fallback;
}

export async function resolveTrickplayStorageMode(libraryId: string, filePath: string): Promise<TrickplayStorageMode> {
	return await resolveTrickplayOverride(
		libraryId,
		filePath,
		serverConfig.trickplay.storageMode,
		(library) => library.trickplayStorageMode,
		(libraryPath) => libraryPath.trickplayStorageMode,
	);
}

/** Pure resolution from an already-loaded library — ingest gets its library through injected dependencies. */
export function resolveTrickplayAutoGenerationForLibrary(library: LocalLibraryWithRelations | undefined, filePath: string): boolean {
	if (!library) return serverConfig.trickplay.autoOnRefresh;

	const index = longestMatchingRootIndex(
		library.paths.map((libraryPath) => resolve(libraryPath.path)),
		resolve(filePath),
	);
	const matched = index === undefined ? undefined : library.paths[index];

	return matched?.trickplayAutoOnRefresh ?? library.trickplayAutoOnRefresh ?? serverConfig.trickplay.autoOnRefresh;
}

/** Whether ingest and technical refresh should queue trickplay for this video. */
export async function resolveTrickplayAutoGeneration(libraryId: string, filePath: string): Promise<boolean> {
	let library: LocalLibraryWithRelations | undefined;
	if (libraryId) library = await librariesRepository.findWithPaths(libraryId, undefined, { skipStats: true });

	return resolveTrickplayAutoGenerationForLibrary(library, filePath);
}
