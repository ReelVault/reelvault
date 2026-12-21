import { afterEach, describe, expect, test } from "bun:test";

import { librariesRepository } from "@/repositories/libraries/libraries.repository";

import { insertMovieMediaFile, insertSeriesEpisode } from "../../../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import {
	insertEpisodes,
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
	test("a title with no files takes no library language", async () => {
		expect(await resolveMetadataLanguage("title-without-files")).toBeUndefined();
	});

	test("a title in a library without an override takes no language", async () => {
		await insertMovieMediaFile(db.client(), "/movies/no-override.mkv", "no-override-title");

		expect(await resolveMetadataLanguage("no-override-title")).toBeUndefined();
	});

	test("an astral path sorts before a BMP path, so its library decides the language", async () => {
		// JS compares UTF-16 code units: U+1F600 (lead surrogate D83D) is below U+E000, while
		// UTF-8 byte order (SQL ORDER BY) puts the BMP path first. The astral library must win.
		await insertMovieMediaFile(db.client(), "/\uE000/movie.mkv", "astral-title");
		await setLibraryLanguage(await libraryIdNamed("Movies"), "de");
		const movie = (await selectMovies(db.client())).find((row) => row.metadataId === "astral-title");
		const astral = await insertLibrary("Astral", "fr");
		await insertMediaFiles(db.client(), {
			libraryId: astral,
			metadataId: "astral-title",
			movieId: movie?.id,
			filePath: "/\u{1F600}/movie.mkv",
			fileName: "movie.mkv",
		});

		expect(await resolveMetadataLanguage("astral-title")).toBe("fr");
	});

	test("a title with many files takes the language of the library holding the lowest path", async () => {
		await insertMovieMediaFile(db.client(), "/cover/m.mkv", "many-title");
		await setLibraryLanguage(await libraryIdNamed("Movies"), "pl");
		const movie = (await selectMovies(db.client())).find((row) => row.metadataId === "many-title");
		const german = await insertLibrary("German many", "de");
		const english = await insertLibrary("English many", "en");
		const french = await insertLibrary("French many", "fr");
		await insertMediaFiles(db.client(), [
			{ libraryId: german, metadataId: "many-title", movieId: movie?.id, filePath: "/cover/b.mkv", fileName: "b.mkv" },
			{ libraryId: english, metadataId: "many-title", movieId: movie?.id, filePath: "/cover/a.mkv", fileName: "a.mkv" },
			{ libraryId: french, metadataId: "many-title", movieId: movie?.id, filePath: "/cover/z.mkv", fileName: "z.mkv" },
		]);

		expect(await resolveMetadataLanguage("many-title")).toBe("en");
	});

	test("a multi-episode file at the lowest path takes its library's language", async () => {
		const series = await insertSeriesEpisode(db.client(), "pl");
		const seriesLibrary = await libraryIdNamed("Series");
		const [episode2] = await insertEpisodes(db.client(), {
			stableKey: "show-1-s1e2",
			seasonId: series.seasonId,
			episodeNumber: 2,
			title: "Episode 2",
		});
		if (!episode2) throw new Error("Expected the episode insert to return a row");
		const english = await insertLibrary("English tie", "en");
		await insertMediaFiles(db.client(), [
			{
				libraryId: seriesLibrary,
				metadataId: series.metadataId,
				episodeId: episode2.id,
				filePath: "/tv/show/s01e01.mkv",
				fileName: "s01e01.mkv",
			},
			{ libraryId: english, metadataId: series.metadataId, episodeId: episode2.id, filePath: "/tv/show/zzzz.mkv", fileName: "zzzz.mkv" },
		]);

		expect(await resolveMetadataLanguage(series.metadataId)).toBe("pl");
	});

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
