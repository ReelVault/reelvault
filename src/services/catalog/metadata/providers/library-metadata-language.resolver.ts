import { peopleRepository } from "@/repositories/catalog/people.repository";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { MemoryCache } from "@/utils/cache/memory.cache";

/**
 * Per-library metadata language overrides. A scan re-reads one library row per
 * file otherwise; the cache is short so a PATCH to the override lands quickly.
 * `""` encodes "no override" because `MemoryCache.get` uses null as a miss.
 */
const libraryLanguageCache = new MemoryCache<string>({ ttlMs: 30_000, maxSize: 64, name: "metadata.libraryLanguage" });

/** Drops the cached metadata-language override after an admin edits the library. */
export function invalidateLibraryLanguageCache(libraryId: string): void {
	libraryLanguageCache.delete(libraryId);
}

/** The library's metadata-language override, if any. */
export async function resolveLibraryLanguage(libraryId: string | undefined): Promise<string | undefined> {
	if (!libraryId) return undefined;

	const cached = libraryLanguageCache.get(libraryId);
	if (cached !== null) return cached || undefined;

	// A failed lookup is not cached: caching it as "no override" would hold the wrong language for the whole TTL.
	let library: Awaited<ReturnType<typeof librariesRepository.findByIdForRead>>;
	try {
		library = await librariesRepository.findByIdForRead(libraryId);
	} catch {
		return undefined;
	}
	const language = library?.metadataLanguage ?? "";
	libraryLanguageCache.set(libraryId, language);

	return language || undefined;
}

/**
 * The metadata-language override of the library holding a title's files. A title
 * can have files in several libraries; the file with the lowest path decides.
 */
export async function resolveMetadataLanguage(metadataId: string): Promise<string | undefined> {
	// The repository returns the files in no fixed order, so the lowest path decides. The
	// comparison stays in JS (code-unit order): SQL ORDER BY file_path uses byte order, which
	// puts astral paths after BMP ones where JS puts them before. A strict `<` scan keeps the
	// first of equal lowest paths, exactly as the stable sort did.
	const files = await mediaRepository.findPathsAndLibrariesByMetadataId(metadataId);
	let root: { filePath: string; libraryId: string } | undefined;
	for (const file of files) {
		if (!root || file.filePath < root.filePath) root = file;
	}

	return await resolveLibraryLanguage(root?.libraryId);
}

/**
 * The metadata language of a person's biography: the override of the library that holds the most titles the
 * person is credited on, the same rule the title refresh applies to its own library. A person with no titles
 * or a library without an override gives undefined, so the provider's default language is used; the server
 * has no metadata language of its own.
 */
export async function resolvePersonLanguage(personId: string): Promise<string | undefined> {
	return await resolveLibraryLanguage(await peopleRepository.findMostCreditedLibraryId(personId));
}
