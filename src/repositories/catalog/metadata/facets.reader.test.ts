import { expect, test } from "bun:test";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import {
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

test("the fused metadata facets are empty when no title matches the filters", async () => {
	await seedCatalog();

	const facets = await readMetadataFacets(
		{ metadataIds: "m-none" },
		["decade", "year", "type", "status", "hasPoster", "watched", "rating"],
		"profile-1",
	);

	expect(facets).toEqual({ decade: {}, year: {}, type: {}, status: {}, hasPoster: {}, watched: {}, rating: {} });
});
