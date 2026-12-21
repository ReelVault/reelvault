import { basename } from "node:path";

import { UNSUPPORTED_ARTWORK_REGEX } from "./artwork.constants";
import type { IgnoredLocalAsset } from "./local-media.utils";

export function selectIgnoredAssets(paths: readonly string[]): IgnoredLocalAsset[] {
	return paths.flatMap((path) => toIgnoredAsset(path));
}

/** Maps one path to the ignored-asset record when its file name is an unsupported artwork type. */
export function toIgnoredAsset(path: string): IgnoredLocalAsset[] {
	const fileName = basename(path);

	return UNSUPPORTED_ARTWORK_REGEX.test(fileName) ? [{ path, fileName, reason: "unsupported-artwork-type" as const }] : [];
}
