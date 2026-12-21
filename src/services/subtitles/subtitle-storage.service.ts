import { resolve } from "node:path";

import type { SubtitleStorageMode } from "@/config/definitions/streaming.definitions";
import { serverConfig } from "@/config/server/server.config";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { isSubpath } from "@/utils/filesystem/path.utils";

/** Longest configured library path wins; an unset override inherits the server setting. */
export async function resolveSubtitleStorageMode(filePath: string): Promise<SubtitleStorageMode> {
	const target = resolve(filePath);
	let bestLength = -1;
	let best: SubtitleStorageMode | null | undefined;
	for (const libraryPath of await librariesRepository.findActiveLibraryPaths()) {
		const root = resolve(libraryPath.path);
		if (root.length <= bestLength || (target !== root && !isSubpath(target, root))) continue;
		bestLength = root.length;
		best = libraryPath.subtitleStorageMode;
	}

	return best ?? serverConfig.subtitles.storageMode;
}
