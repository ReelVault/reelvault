import { resolve } from "node:path";
import type { SubtitleStorageMode } from "@/config/definitions/streaming.definitions";
import { serverConfig } from "@/config/server/server.config";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { longestMatchingRootIndex } from "@/utils/filesystem/path.utils";

/** Longest configured library path wins; an unset override inherits the server setting. */
export async function resolveSubtitleStorageMode(filePath: string): Promise<SubtitleStorageMode> {
	const libraryPaths = await librariesRepository.findActiveLibraryPaths();
	const index = longestMatchingRootIndex(
		libraryPaths.map((libraryPath) => resolve(libraryPath.path)),
		resolve(filePath),
	);

	const matched = index === undefined ? undefined : libraryPaths[index];

	return matched?.subtitleStorageMode ?? serverConfig.subtitles.storageMode;
}
