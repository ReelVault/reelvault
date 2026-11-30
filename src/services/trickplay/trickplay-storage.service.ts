import { resolve } from "node:path";
import type { TrickplayStorageMode } from "@/config/definitions/trickplay.definitions";
import { serverConfig } from "@/config/server/server.config";
import { librariesRepository } from "@/repositories/libraries.repository";
import { isSubpath } from "@/utils/path.utils";

/**
 * The server default, overridable on a library and then on the longest library
 * path that contains the video. `null` at either level means "inherit".
 */
export async function resolveTrickplayStorageMode(libraryId: string, filePath: string): Promise<TrickplayStorageMode> {
	const fallback = serverConfig.trickplay.storageMode;
	if (!libraryId) return fallback;

	const library = await librariesRepository.findWithPaths(libraryId);
	if (!library) return fallback;

	const target = resolve(filePath);
	let bestLength = -1;
	let pathOverride: TrickplayStorageMode | null | undefined;
	for (const libraryPath of library.paths) {
		const root = resolve(libraryPath.path);
		if (root.length <= bestLength || (target !== root && !isSubpath(target, root))) continue;
		bestLength = root.length;
		pathOverride = libraryPath.trickplayStorageMode;
	}

	return pathOverride ?? library.trickplayStorageMode ?? fallback;
}
