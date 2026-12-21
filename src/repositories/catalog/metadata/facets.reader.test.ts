import { expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import {
	insertGenres,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertPlaybackProgress,
	insertProfiles,
	insertUserRatings,
	insertUsers,
} from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { readMetadataFacets } from "./facets.reader";

const db = useTestDatabase();

/** Seven titles spanning years, types, statuses and poster flags, one without a parseable year and one without a status. */
async function seedCatalog(): Promise<void> {
	const client = db.client();
	await insertUsers(client, { id: "user-1", name: "User", email: "user@example.com", emailVerified: true });
	await insertProfiles(client, [{ id: "profile-1", userId: "user-1", name: "Ada" }]);
	await insertLibraries(client, [{ id: "lib-1", name: "Films", type: "movies" }]);
	await insertMetadata(client, [
		{ id: "m-1", stableKey: "m-1", title: "Alpha", type: "movie", releaseDate: "1999-05-01", status: "Released", hasPoster: true },
		{ id: "m-2", stableKey: "m-2", title: "Beta", type: "tv_show", releaseDate: "2004-08-12", status: "Released", hasPoster: false },
		{ id: "m-3", stableKey: "m-3", title: "Gamma", type: "movie", releaseDate: "2004-01-15", status: "Ended", hasPoster: true },
		{ id: "m-4", stableKey: "m-4", title: "Delta", type: "tv_show", releaseDate: "2018-03-02", status: "Ended", hasPoster: false },
		{ id: "m-5", stableKey: "m-5", title: "Epsilon", type: "movie", releaseDate: "2018-11-01", status: null, hasPoster: true },
		{ id: "m-6", stableKey: "m-6", title: "Zeta", type: "movie", releaseDate: "not-a-date", status: "", hasPoster: false },
		{ id: "m-7", stableKey: "m-7", title: "Eta", type: "movie", releaseDate: "1990-01-01", status: "Released", hasPoster: false },
	]);
	await client.insert(schema.movies).values([
		{ id: "movie-1", stableKey: "m-1", metadataId: "m-1" },
		{ id: "movie-3", stableKey: "m-3", metadataId: "m-3" },
		{ id: "movie-5", stableKey: "m-5", metadataId: "m-5" },
		{ id: "movie-6", stableKey: "m-6", metadataId: "m-6" },
		{ id: "movie-7", stableKey: "m-7", metadataId: "m-7" },
	]);
	await insertMediaFiles(client, [
		{ id: "f-1", libraryId: "lib-1", metadataId: "m-1", movieId: "movie-1", filePath: "/films/alpha.mkv", fileName: "alpha.mkv" },
		{ id: "f-2", libraryId: "lib-1", metadataId: "m-3", movieId: "movie-3", filePath: "/films/gamma.mkv", fileName: "gamma.mkv" },
	]);
	await insertPlaybackProgress(client, [
		{ profileId: "profile-1", mediaFileId: "f-1", position: 100, duration: 100, completed: true },
		{ profileId: "profile-1", mediaFileId: "f-2", position: 30, duration: 100, completed: false },
	]);
	await insertUserRatings(client, [
		{ profileId: "profile-1", metadataId: "m-1", rating: 2 },
		{ profileId: "profile-1", metadataId: "m-2", rating: 0 },
	]);
}

test("the fused metadata facets count every bucket over the seeded catalog", async () => {
	await seedCatalog();

	const facets = await readMetadataFacets({}, ["decade", "year", "type", "status", "hasPoster", "watched", "rating"], "profile-1");

	expect(facets).toEqual({
		decade: {
			"1990": { value: "1990", count: 2, exhaustive: true },
			"2000": { value: "2000", count: 2, exhaustive: true },
			"2010": { value: "2010", count: 2, exhaustive: true },
		},
		year: {
			"1999": { value: "1999", count: 1, exhaustive: true },
			"2004": { value: "2004", count: 2, exhaustive: true },
			"2018": { value: "2018", count: 2, exhaustive: true },
			"1990": { value: "1990", count: 1, exhaustive: true },
		},
		type: {
			movie: { value: "movie", count: 5, exhaustive: true },
			tv_show: { value: "tv_show", count: 2, exhaustive: true },
		},
		status: {
			Released: { value: "Released", count: 3, exhaustive: true },
			Ended: { value: "Ended", count: 2, exhaustive: true },
		},
		hasPoster: {
			true: { value: "true", count: 3, exhaustive: true },
			false: { value: "false", count: 4, exhaustive: true },
		},
		watched: {
			watched: { value: "watched", count: 1, exhaustive: true },
			in_progress: { value: "in_progress", count: 1, exhaustive: true },
			unwatched: { value: "unwatched", count: 5, exhaustive: true },
		},
		rating: {
			liked: { value: "liked", count: 1, exhaustive: true },
			disliked: { value: "disliked", count: 1, exhaustive: true },
			unrated: { value: "unrated", count: 5, exhaustive: true },
		},
	});
	// Integer-like bucket keys enumerate in ascending numeric order in a plain object.
	expect(Object.keys(facets.year ?? {})).toEqual(["1990", "1999", "2004", "2018"]);
	expect(Object.keys(facets.decade ?? {})).toEqual(["1990", "2000", "2010"]);
	expect(Object.keys(facets.type ?? {})).toEqual(["movie", "tv_show"]);
});

test("each fused facet drops its own filter but honours the other filters", async () => {
	await seedCatalog();

	const facets = await readMetadataFacets(
		{ type: "movie", decade: 1990, hasPoster: true, status: "Released" },
		["decade", "year", "type", "status", "hasPoster"],
		"profile-1",
	);

	expect(facets).toEqual({
		decade: { "1990": { value: "1990", count: 1, exhaustive: true } },
		year: { "1999": { value: "1999", count: 1, exhaustive: true } },
		type: { movie: { value: "movie", count: 1, exhaustive: true } },
		status: { Released: { value: "Released", count: 1, exhaustive: true } },
		hasPoster: {
			true: { value: "true", count: 1, exhaustive: true },
			false: { value: "false", count: 1, exhaustive: true },
		},
	});
});

/**
 * Five titles over two libraries plus an empty one: Alpha carries two genres and
 * two files in Films, Epsilon has genres but no files, Delta a file but no genre.
 */
async function seedGenreLibraryCatalog(): Promise<void> {
	const client = db.client();
	await insertLibraries(client, [
		{ id: "lib-a", name: "Films", type: "movies" },
		{ id: "lib-b", name: "Shows", type: "movies" },
		{ id: "lib-empty", name: "Empty", type: "movies" },
	]);
	await insertGenres(client, [
		{ id: "g-action", stableKey: "g-action", name: "Action" },
		{ id: "g-drama", stableKey: "g-drama", name: "Drama" },
		{ id: "g-comedy", stableKey: "g-comedy", name: "Comedy" },
		{ id: "g-unused", stableKey: "g-unused", name: "Unused" },
	]);
	await insertMetadata(client, [
		{ id: "m-1", stableKey: "m-1", title: "Alpha", type: "movie", releaseDate: "2024-01-01", status: "Released", hasPoster: false },
		{ id: "m-2", stableKey: "m-2", title: "Beta", type: "movie", releaseDate: "2024-01-01", status: "Released", hasPoster: false },
		{ id: "m-3", stableKey: "m-3", title: "Gamma", type: "movie", releaseDate: "2024-01-01", status: "Released", hasPoster: false },
		{ id: "m-4", stableKey: "m-4", title: "Delta", type: "movie", releaseDate: "2024-01-01", status: "Released", hasPoster: false },
		{ id: "m-5", stableKey: "m-5", title: "Epsilon", type: "movie", releaseDate: "2024-01-01", status: "Released", hasPoster: false },
	]);
	await client.insert(schema.movies).values([
		{ id: "movie-m-1", stableKey: "m-1", metadataId: "m-1" },
		{ id: "movie-m-2", stableKey: "m-2", metadataId: "m-2" },
		{ id: "movie-m-3", stableKey: "m-3", metadataId: "m-3" },
		{ id: "movie-m-4", stableKey: "m-4", metadataId: "m-4" },
	]);
	await client.insert(schema.metadataGenres).values([
		{ metadataId: "m-1", genreId: "g-action" },
		{ metadataId: "m-1", genreId: "g-drama" },
		{ metadataId: "m-2", genreId: "g-action" },
		{ metadataId: "m-3", genreId: "g-drama" },
		{ metadataId: "m-3", genreId: "g-comedy" },
		{ metadataId: "m-5", genreId: "g-action" },
		{ metadataId: "m-5", genreId: "g-comedy" },
	]);
	await insertMediaFiles(client, [
		{
			id: "f-1",
			libraryId: "lib-a",
			metadataId: "m-1",
			movieId: "movie-m-1",
			isDefault: true,
			filePath: "/films/alpha-1.mkv",
			fileName: "alpha-1.mkv",
		},
		{
			id: "f-2",
			libraryId: "lib-a",
			metadataId: "m-1",
			movieId: "movie-m-1",
			isDefault: false,
			filePath: "/films/alpha-2.mkv",
			fileName: "alpha-2.mkv",
		},
		{
			id: "f-3",
			libraryId: "lib-b",
			metadataId: "m-1",
			movieId: "movie-m-1",
			isDefault: false,
			filePath: "/shows/alpha.mkv",
			fileName: "alpha.mkv",
		},
		{
			id: "f-4",
			libraryId: "lib-a",
			metadataId: "m-2",
			movieId: "movie-m-2",
			isDefault: true,
			filePath: "/films/beta.mkv",
			fileName: "beta.mkv",
		},
		{
			id: "f-5",
			libraryId: "lib-b",
			metadataId: "m-3",
			movieId: "movie-m-3",
			isDefault: true,
			filePath: "/shows/gamma.mkv",
			fileName: "gamma.mkv",
		},
		{
			id: "f-6",
			libraryId: "lib-a",
			metadataId: "m-4",
			movieId: "movie-m-4",
			isDefault: true,
			filePath: "/films/delta.mkv",
			fileName: "delta.mkv",
		},
	]);
}

test("genre and library facets count a multi-genre multi-file title once per bucket", async () => {
	await seedGenreLibraryCatalog();

	const facets = await readMetadataFacets({}, ["genre", "library"]);

	expect(facets).toEqual({
		genre: {
			"g-action": { value: "g-action", label: "Action", count: 3, exhaustive: true },
			"g-comedy": { value: "g-comedy", label: "Comedy", count: 2, exhaustive: true },
			"g-drama": { value: "g-drama", label: "Drama", count: 2, exhaustive: true },
		},
		library: {
			"lib-a": { value: "lib-a", label: "Films", count: 3, exhaustive: true },
			"lib-b": { value: "lib-b", label: "Shows", count: 2, exhaustive: true },
		},
	});
});

test("the genre facet ignores its own genre filter while the library facet honours it", async () => {
	await seedGenreLibraryCatalog();

	const facets = await readMetadataFacets({ genreIds: "g-action" }, ["genre", "library"]);

	expect(facets).toEqual({
		genre: {
			"g-action": { value: "g-action", label: "Action", count: 3, exhaustive: true },
			"g-comedy": { value: "g-comedy", label: "Comedy", count: 2, exhaustive: true },
			"g-drama": { value: "g-drama", label: "Drama", count: 2, exhaustive: true },
		},
		library: {
			"lib-a": { value: "lib-a", label: "Films", count: 2, exhaustive: true },
			"lib-b": { value: "lib-b", label: "Shows", count: 1, exhaustive: true },
		},
	});
});

test("the library facet ignores its own library filter while the genre facet honours it", async () => {
	await seedGenreLibraryCatalog();

	const facets = await readMetadataFacets({ libraryIds: "lib-a" }, ["genre", "library"]);

	expect(facets).toEqual({
		genre: {
			"g-action": { value: "g-action", label: "Action", count: 2, exhaustive: true },
			"g-drama": { value: "g-drama", label: "Drama", count: 1, exhaustive: true },
		},
		library: {
			"lib-a": { value: "lib-a", label: "Films", count: 3, exhaustive: true },
			"lib-b": { value: "lib-b", label: "Shows", count: 2, exhaustive: true },
		},
	});
});

test("combined genre and library filters narrow each facet to the other filter", async () => {
	await seedGenreLibraryCatalog();

	const facets = await readMetadataFacets({ genreIds: "g-action", libraryIds: "lib-a" }, ["genre", "library"]);

	expect(facets).toEqual({
		genre: {
			"g-action": { value: "g-action", label: "Action", count: 2, exhaustive: true },
			"g-drama": { value: "g-drama", label: "Drama", count: 1, exhaustive: true },
		},
		library: {
			"lib-a": { value: "lib-a", label: "Films", count: 2, exhaustive: true },
			"lib-b": { value: "lib-b", label: "Shows", count: 1, exhaustive: true },
		},
	});
});

test("an empty library leaves the genre facet empty", async () => {
	await seedGenreLibraryCatalog();

	const facets = await readMetadataFacets({ libraryIds: "lib-empty" }, ["genre", "library"]);

	expect(facets).toEqual({
		genre: {},
		library: {
			"lib-a": { value: "lib-a", label: "Films", count: 3, exhaustive: true },
			"lib-b": { value: "lib-b", label: "Shows", count: 2, exhaustive: true },
		},
	});
});

test("genre and library facets are empty over an empty catalog", async () => {
	const facets = await readMetadataFacets({}, ["genre", "library"]);
	const filtered = await readMetadataFacets({ type: "movie" }, ["genre", "library"]);

	expect(facets).toEqual({ genre: {}, library: {} });
	expect(filtered).toEqual({ genre: {}, library: {} });
});

// Orphan junction rows cannot exist with foreign_keys on (the database
// factory enables it), so the unfiltered shortcut's reliance on FK integrity
// is only observable by seeding them with enforcement off: the unfiltered
// facets count the ghost title, the filtered ones join metadata and drop it.
test("an orphan junction row counts only in the unfiltered genre and library facets", async () => {
	await seedGenreLibraryCatalog();
	const client = db.client();
	db.sqlite().run("PRAGMA foreign_keys = OFF");
	try {
		await client.insert(schema.metadataGenres).values([{ metadataId: "m-ghost", genreId: "g-action" }]);
		await insertMediaFiles(client, [
			{
				id: "f-ghost",
				libraryId: "lib-a",
				metadataId: "m-ghost",
				movieId: "movie-ghost",
				filePath: "/films/ghost.mkv",
				fileName: "ghost.mkv",
			},
		]);
	} finally {
		db.sqlite().run("PRAGMA foreign_keys = ON");
	}

	const facets = await readMetadataFacets({}, ["genre", "library"]);
	const filtered = await readMetadataFacets({ type: "movie" }, ["genre", "library"]);

	expect(facets).toEqual({
		genre: {
			"g-action": { value: "g-action", label: "Action", count: 4, exhaustive: true },
			"g-comedy": { value: "g-comedy", label: "Comedy", count: 2, exhaustive: true },
			"g-drama": { value: "g-drama", label: "Drama", count: 2, exhaustive: true },
		},
		library: {
			"lib-a": { value: "lib-a", label: "Films", count: 4, exhaustive: true },
			"lib-b": { value: "lib-b", label: "Shows", count: 2, exhaustive: true },
		},
	});
	expect(filtered).toEqual({
		genre: {
			"g-action": { value: "g-action", label: "Action", count: 3, exhaustive: true },
			"g-comedy": { value: "g-comedy", label: "Comedy", count: 2, exhaustive: true },
			"g-drama": { value: "g-drama", label: "Drama", count: 2, exhaustive: true },
		},
		library: {
			"lib-a": { value: "lib-a", label: "Films", count: 3, exhaustive: true },
			"lib-b": { value: "lib-b", label: "Shows", count: 2, exhaustive: true },
		},
	});
});

/**
 * Three titles for the stream facets: Alpha has three files repeating and
 * crossing buckets (two 1080p-bucket heights, a 720p file, EN/en audio and
 * subtitle rows across files), Beta shares Alpha's 720p and en buckets, and
 * Gamma alone carries 2160p and fr and has no poster.
 */
async function seedStreamCatalog(): Promise<void> {
	const client = db.client();
	await insertLibraries(client, [{ id: "lib-s", name: "Films", type: "movies" }]);
	await insertMetadata(client, [
		{ id: "m-s1", stableKey: "m-s1", title: "Alpha", type: "movie", releaseDate: "2024-01-01", status: "Released", hasPoster: true },
		{ id: "m-s2", stableKey: "m-s2", title: "Beta", type: "movie", releaseDate: "2024-01-01", status: "Released", hasPoster: true },
		{ id: "m-s3", stableKey: "m-s3", title: "Gamma", type: "movie", releaseDate: "2024-01-01", status: "Released", hasPoster: false },
	]);
	await client.insert(schema.movies).values([
		{ id: "movie-s1", stableKey: "m-s1", metadataId: "m-s1" },
		{ id: "movie-s2", stableKey: "m-s2", metadataId: "m-s2" },
		{ id: "movie-s3", stableKey: "m-s3", metadataId: "m-s3" },
	]);
	await insertMediaFiles(client, [
		{ id: "f-s1", libraryId: "lib-s", metadataId: "m-s1", movieId: "movie-s1", filePath: "/films/alpha-1.mkv", fileName: "alpha-1.mkv" },
		{ id: "f-s2", libraryId: "lib-s", metadataId: "m-s1", movieId: "movie-s1", filePath: "/films/alpha-2.mkv", fileName: "alpha-2.mkv" },
		{ id: "f-s3", libraryId: "lib-s", metadataId: "m-s1", movieId: "movie-s1", filePath: "/films/alpha-3.mkv", fileName: "alpha-3.mkv" },
		{ id: "f-s4", libraryId: "lib-s", metadataId: "m-s2", movieId: "movie-s2", filePath: "/films/beta.mkv", fileName: "beta.mkv" },
		{ id: "f-s5", libraryId: "lib-s", metadataId: "m-s3", movieId: "movie-s3", filePath: "/films/gamma.mkv", fileName: "gamma.mkv" },
	]);
	await client.insert(schema.mediaFileVideoStreams).values([
		{ mediaFileId: "f-s1", index: 0, codecName: "h264", width: 1920, height: 1080 },
		{ mediaFileId: "f-s2", index: 0, codecName: "hevc", width: 2560, height: 1440 },
		{ mediaFileId: "f-s3", index: 0, codecName: "h264", width: 1280, height: 720 },
		{ mediaFileId: "f-s4", index: 0, codecName: "h264", width: 1280, height: 720 },
		{ mediaFileId: "f-s5", index: 0, codecName: "hevc", width: 3840, height: 2160 },
	]);
	await client.insert(schema.mediaFileAudioStreams).values([
		{ mediaFileId: "f-s1", index: 0, codecName: "aac", channels: 2, language: "en" },
		{ mediaFileId: "f-s2", index: 0, codecName: "aac", channels: 2, language: "EN" },
		{ mediaFileId: "f-s3", index: 0, codecName: "aac", channels: 2, language: "pl" },
		{ mediaFileId: "f-s3", index: 1, codecName: "ac3", channels: 2, language: "pl" },
		{ mediaFileId: "f-s4", index: 0, codecName: "aac", channels: 2, language: "en" },
		{ mediaFileId: "f-s5", index: 0, codecName: "aac", channels: 2, language: null },
	]);
	await client.insert(schema.subtitles).values([
		{ mediaFileId: "f-s1", language: "en", format: "srt", type: "embedded", streamIndex: 0 },
		{ mediaFileId: "f-s1", language: "en", format: "ass", type: "embedded", streamIndex: 1 },
		{ mediaFileId: "f-s2", language: "EN", format: "srt", type: "embedded", streamIndex: 0 },
		{ mediaFileId: "f-s3", language: "de", format: "srt", type: "embedded", streamIndex: 0 },
		{ mediaFileId: "f-s4", language: "en", format: "srt", type: "embedded", streamIndex: 0 },
		{ mediaFileId: "f-s5", language: "fr", format: "srt", type: "embedded", streamIndex: 0 },
	]);
}

test("stream facets count a title once per bucket when its files repeat the bucket", async () => {
	await seedStreamCatalog();

	const facets = await readMetadataFacets({}, ["resolution", "subtitleLanguage", "audioLanguage"]);

	expect(facets).toEqual({
		resolution: {
			"720p": { value: "720p", count: 2, exhaustive: true },
			"1080p": { value: "1080p", count: 1, exhaustive: true },
			"2160p": { value: "2160p", count: 1, exhaustive: true },
		},
		subtitleLanguage: {
			en: { value: "en", count: 2, exhaustive: true },
			de: { value: "de", count: 1, exhaustive: true },
			fr: { value: "fr", count: 1, exhaustive: true },
		},
		audioLanguage: {
			en: { value: "en", count: 2, exhaustive: true },
			pl: { value: "pl", count: 1, exhaustive: true },
		},
	});
	expect(Object.keys(facets.resolution ?? {})).toEqual(["720p", "1080p", "2160p"]);
	expect(Object.keys(facets.subtitleLanguage ?? {})).toEqual(["en", "de", "fr"]);
	expect(Object.keys(facets.audioLanguage ?? {})).toEqual(["en", "pl"]);
});

test("stream facets honour a title filter while counting a title once per bucket", async () => {
	await seedStreamCatalog();

	const facets = await readMetadataFacets({ hasPoster: true }, ["resolution", "subtitleLanguage", "audioLanguage"]);

	expect(facets).toEqual({
		resolution: {
			"720p": { value: "720p", count: 2, exhaustive: true },
			"1080p": { value: "1080p", count: 1, exhaustive: true },
		},
		subtitleLanguage: {
			en: { value: "en", count: 2, exhaustive: true },
			de: { value: "de", count: 1, exhaustive: true },
		},
		audioLanguage: {
			en: { value: "en", count: 2, exhaustive: true },
			pl: { value: "pl", count: 1, exhaustive: true },
		},
	});
	expect(Object.keys(facets.resolution ?? {})).toEqual(["720p", "1080p"]);
});

test("stream facets are empty over an empty catalog", async () => {
	const facets = await readMetadataFacets({}, ["resolution", "subtitleLanguage", "audioLanguage"]);
	const filtered = await readMetadataFacets({ hasPoster: true }, ["resolution", "subtitleLanguage", "audioLanguage"]);

	expect(facets).toEqual({ resolution: {}, subtitleLanguage: {}, audioLanguage: {} });
	expect(filtered).toEqual({ resolution: {}, subtitleLanguage: {}, audioLanguage: {} });
});

test("the fused metadata facets are empty when no title matches the filters", async () => {
	await seedCatalog();

	const facets = await readMetadataFacets(
		{ metadataIds: "m-none" },
		["decade", "year", "type", "status", "hasPoster", "watched", "rating"],
		"profile-1",
	);

	expect(facets).toEqual({ decade: {}, year: {}, type: {}, status: {}, hasPoster: {}, watched: {}, rating: {} });
});
