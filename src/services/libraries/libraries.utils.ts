import { resolve } from "node:path";

import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { DomainError } from "@/utils/errors/domain.errors";
import { statWithTimeout } from "@/utils/filesystem/file.utils";
import { isSubpath, resolveConfinedRealPath } from "@/utils/filesystem/path.utils";
import { LANGUAGE_TAG_PATTERN } from "@/utils/text/language.utils";

import { LIBRARY_ICON_MAX_LENGTH, LUCIDE_ICON_PATTERN } from "./library-icon.utils";

/** The path of every active library folder: the roots a plugin analysis may read its inputs from. */
export async function activeLibraryRootPaths(): Promise<string[]> {
	return (await librariesRepository.findActiveLibraryPaths()).map((libraryPath) => libraryPath.path);
}

/**
 * Resolves a stored media path against the active library roots, following
 * symlinks so a file swapped after scanning cannot point outside its library.
 * Returns the confined real path, or undefined when the path lexically escapes
 * every active root or resolves outside them. A missing file inside a root
 * keeps its lexical path so callers report their normal not-found error.
 */
export async function resolveConfinedLibraryFilePath(filePath: string): Promise<string | undefined> {
	const roots = (await activeLibraryRootPaths()).map((root) => resolve(root));
	if (roots.length === 0) return undefined;

	const candidate = resolve(filePath);
	if (!roots.some((root) => isSubpath(candidate, root))) return undefined;

	const confined = await resolveConfinedRealPath(candidate, roots, { freshRoots: true });
	if (confined.status === "confined") return confined.path;
	if (confined.status === "escaped") return undefined;

	return candidate;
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
