import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { DomainError } from "@/utils/errors/domain.errors";
import { statWithTimeout } from "@/utils/filesystem/file.utils";
import { LANGUAGE_TAG_PATTERN } from "@/utils/text/language.utils";
import { LIBRARY_ICON_MAX_LENGTH, LUCIDE_ICON_PATTERN } from "./library-icon.utils";

/** The path of every active library folder: the roots a plugin analysis may read its inputs from. */
export async function activeLibraryRootPaths(): Promise<string[]> {
	return (await librariesRepository.findActiveLibraryPaths()).map((libraryPath) => libraryPath.path);
}

/** Cached routes a library mutation can stale: the list itself and the catalog filter options it feeds. */
export const LIBRARY_WRITE_PATH_PREFIXES = ["/v1/libraries", "/v1/metadata/filter-options"] as const;

/** Whether a configured path can be stat-ed right now (`exists` means the stat succeeded), and whether it is a directory. */
export async function describePath(path: string): Promise<{ exists: boolean; isDirectory: boolean }> {
	try {
		return { exists: true, isDirectory: (await statWithTimeout(path)).isDirectory() };
	} catch {
		return { exists: false, isDirectory: false };
	}
}

/**
 * Server-owned normalization for the per-library metadata language override:
 * `null`/empty clears it, otherwise an ISO language tag is required.
 * `undefined` (field absent) keeps the stored value untouched on updates.
 */
export function normalizeMetadataLanguage(value: string | null | undefined): string | null | undefined {
	if (value === undefined) return undefined;
	if (value === null) return null;

	const trimmed = value.trim();
	if (!trimmed) return null;

	if (!LANGUAGE_TAG_PATTERN.test(trimmed)) {
		throw new DomainError("validation", "metadataLanguage must be an ISO language code like 'pl' or 'en-US'", {
			code: "library.invalid_metadata_language",
		});
	}

	return trimmed;
}

/**
 * Server-owned check for a client's `icon`: `null` resets to the type's default
 * icon, a `lucide:` name must match the built-in pattern, and `undefined` keeps
 * the stored value. An `upload:` value is set only by the icon upload route.
 */
export function normalizeLibraryIcon(value: string | null | undefined): string | null | undefined {
	if (value === undefined || value === null) return value;

	if (value.length > LIBRARY_ICON_MAX_LENGTH || !LUCIDE_ICON_PATTERN.test(value)) {
		throw new DomainError("validation", "icon must be a built-in lucide icon such as 'lucide:film'", { code: "library.invalid_icon" });
	}

	return value;
}
