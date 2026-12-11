import { afterEach, describe, expect, test } from "bun:test";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { insertMovieMediaFile } from "../../../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import {
	insertLibraries,
	insertMediaFiles,
	selectLibraries,
	selectMovies,
	updateLibraryLanguage,
} from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { invalidateLibraryLanguageCache, resolveLibraryLanguage, resolveMetadataLanguage } from "./library-metadata-language.resolver";

const db = useTestDatabase();
const stubs: MethodStub[] = [];
const touchedLibraryIds: string[] = [];

afterEach(() => {
	for (const libraryId of touchedLibraryIds.splice(0)) invalidateLibraryLanguageCache(libraryId);
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

async function insertLibrary(name: string, metadataLanguage: string): Promise<string> {
	const [library] = await insertLibraries(db.client(), { name, type: "movies", metadataLanguage });
	if (!library) throw new Error("Expected the library insert to return a row");

	return library.id;
}

async function libraryIdNamed(name: string): Promise<string> {
	const library = (await selectLibraries(db.client())).find((row) => row.name === name);
	if (!library) throw new Error(`The ${name} library is missing`);
	touchedLibraryIds.push(library.id);

	return library.id;
}

async function setLibraryLanguage(libraryId: string, language: string): Promise<void> {
	await updateLibraryLanguage(db.client(), libraryId, language);
}

describe("resolveLibraryLanguage", () => {
	test("does not cache a failed lookup, so the next read returns the stored override", async () => {
		const libraryId = await insertLibrary("Polish movies", "pl");
		const original = librariesRepository.findByIdForRead.bind(librariesRepository);
		let failNext = true;
		stubs.push(
			stubMethod(librariesRepository, "findByIdForRead", (id: string) => {
				if (failNext) {
					failNext = false;

					return Promise.reject(new Error("database is locked"));
				}

				return original(id);
			}),
		);

		expect(await resolveLibraryLanguage(libraryId)).toBeUndefined();
		expect(await resolveLibraryLanguage(libraryId)).toBe("pl");
	});
});

describe("resolveMetadataLanguage", () => {
	test("a title takes the metadata language of the library that holds its file", async () => {
		await insertMovieMediaFile(db.client(), "/movies/lang-a.mkv", "lang-title-a");
		await setLibraryLanguage(await libraryIdNamed("Movies"), "pl");

		expect(await resolveMetadataLanguage("lang-title-a")).toBe("pl");
	});

	test("an edited override takes effect once the cached value is dropped", async () => {
		await insertMovieMediaFile(db.client(), "/movies/lang-e.mkv", "lang-title-e");
		const libraryId = await libraryIdNamed("Movies");
		await setLibraryLanguage(libraryId, "pl");
		expect(await resolveMetadataLanguage("lang-title-e")).toBe("pl");

		await setLibraryLanguage(libraryId, "de");
		expect(await resolveMetadataLanguage("lang-title-e")).toBe("pl");

		invalidateLibraryLanguageCache(libraryId);
		expect(await resolveMetadataLanguage("lang-title-e")).toBe("de");
	});

	test("takes the override of the library holding the file with the lowest path", async () => {
		// The first file (under /z, in the "Movies" library) is inserted before the second, so insertion order alone would pick "pl".
		await insertLibrary("Movies", "pl");
		await insertMovieMediaFile(db.client(), "/z/movie.mkv", "movie-1");
		const movie = (await selectMovies(db.client())).find((row) => row.metadataId === "movie-1");
		const english = await insertLibrary("English", "en");
		await insertMediaFiles(db.client(), {
			libraryId: english,
			metadataId: "movie-1",
			movieId: movie?.id,
			filePath: "/a/movie.mkv",
			fileName: "movie.mkv",
		});

		expect(await resolveMetadataLanguage("movie-1")).toBe("en");
	});
});
