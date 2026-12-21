import { afterEach, beforeEach, expect, test } from "bun:test";

import { type FacetResult, FacetResultsSchema } from "@reelvault/sdk/common";
import { Value } from "@sinclair/typebox/value";
import { Elysia } from "elysia";

import { responseCacheMiddleware } from "@/api/middleware/cache/response-cache.middleware";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets, rateLimitMiddleware } from "@/api/middleware/http/rate-limit.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { clearDefaultFacetCache } from "@/services/catalog/metadata/records/facets.cache";
import {
	CATALOG_LIST_PATH_PREFIXES,
	invalidateResponseBodies,
	invalidateResponseBodiesForPathPrefixes,
} from "@/utils/cache/response-body.cache";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import {
	insertGenres,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertPlaybackProgress,
	insertProfiles,
	insertUserRatings,
	insertUsers,
	insertWatchedHistory,
} from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { metadataRoutes } from "./metadata.routes";

const app = new Elysia({ prefix: "/v1" })
	.use(domainErrorsMiddleware)
	.use(rateLimitMiddleware)
	.use(responseCacheMiddleware)
	.use(metadataRoutes);
const { client } = useTestDatabase();
const stubs: MethodStub[] = [];

beforeEach(() => {
	clearRateLimitBuckets();
	invalidateResponseBodies();
	profilesRepository.invalidateCached("profile-1");
	profilesRepository.invalidateCached("profile-2");
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	invalidateResponseBodies();
	clearRateLimitBuckets();
	profilesRepository.invalidateCached("profile-1");
	profilesRepository.invalidateCached("profile-2");
});

interface FacetBody {
	genre?: FacetResult;
	decade?: FacetResult;
	library?: FacetResult;
	watched?: FacetResult;
	rating?: FacetResult;
	hasPoster?: FacetResult;
	year?: FacetResult;
	type?: FacetResult;
	status?: FacetResult;
	resolution?: FacetResult;
	subtitleLanguage?: FacetResult;
	audioLanguage?: FacetResult;
	code?: string;
	params?: Record<string, string>;
}

async function get(path: string, profileId?: string): Promise<{ status: number; body: FacetBody }> {
	const response = await app.handle(
		new Request(`http://localhost${path}`, {
			headers: {
				authorization: "Bearer test",
				...(profileId ? { "x-profile-id": profileId } : {}),
			},
		}),
	);

	return { status: response.status, body: (await response.json()) as FacetBody };
}

function signIn(): void {
	stubs.push(stubSignedInSession("user-1"));
}

async function seedProfilesAndCatalog(): Promise<void> {
	await insertUsers(client(), { id: "user-1", name: "User", email: "user@example.com", emailVerified: true });
	await insertProfiles(client(), [
		{ id: "profile-1", userId: "user-1", name: "Ada" },
		{ id: "profile-2", userId: "user-1", name: "Grace" },
	]);
	await insertLibraries(client(), [
		{ id: "lib-1", name: "Films", type: "movies" },
		{ id: "lib-2", name: "Archives", type: "movies" },
	]);
	await insertGenres(client(), [
		{ id: "g-action", stableKey: "action", name: "Action" },
		{ id: "g-drama", stableKey: "drama", name: "Drama" },
	]);
	await insertMetadata(client(), [
		{
			id: "m-1",
			stableKey: "alpha",
			title: "Alpha",
			type: "movie",
			releaseDate: "1999-05-01",
			ratingValue: 8.5,
			hasPoster: true,
			latestMediaCreatedAt: new Date("2024-01-01T00:00:00.000Z"),
		},
		{
			id: "m-2",
			stableKey: "beta",
			title: "Beta",
			type: "movie",
			releaseDate: "2004-08-12",
			ratingValue: 6,
			hasPoster: false,
			latestMediaCreatedAt: new Date("2024-01-02T00:00:00.000Z"),
		},
		{
			id: "m-3",
			stableKey: "gamma",
			title: "Gamma",
			type: "movie",
			releaseDate: "2018-03-02",
			hasPoster: true,
			latestMediaCreatedAt: new Date("2024-01-03T00:00:00.000Z"),
		},
		{
			id: "m-4",
			stableKey: "delta",
			title: "Delta",
			type: "movie",
			releaseDate: "2018-11-01",
			ratingValue: 9,
			hasPoster: false,
			latestMediaCreatedAt: new Date("2024-01-04T00:00:00.000Z"),
		},
	]);
	await client()
		.insert(schema.movies)
		.values([
			{ id: "movie-1", stableKey: "alpha", metadataId: "m-1" },
			{ id: "movie-2", stableKey: "beta", metadataId: "m-2" },
			{ id: "movie-3", stableKey: "gamma", metadataId: "m-3" },
			{ id: "movie-4", stableKey: "delta", metadataId: "m-4" },
		]);
	await insertMediaFiles(client(), [
		{ id: "f-1", libraryId: "lib-1", metadataId: "m-1", movieId: "movie-1", filePath: "/films/alpha.mkv", fileName: "alpha.mkv" },
		{ id: "f-2", libraryId: "lib-2", metadataId: "m-2", movieId: "movie-2", filePath: "/archives/beta.mkv", fileName: "beta.mkv" },
		{ id: "f-3", libraryId: "lib-1", metadataId: "m-3", movieId: "movie-3", filePath: "/films/gamma.mkv", fileName: "gamma.mkv" },
		{ id: "f-4", libraryId: "lib-2", metadataId: "m-4", movieId: "movie-4", filePath: "/archives/delta.mkv", fileName: "delta.mkv" },
	]);
	await client()
		.insert(schema.metadataGenres)
		.values([
			{ metadataId: "m-1", genreId: "g-action" },
			{ metadataId: "m-2", genreId: "g-drama" },
			{ metadataId: "m-3", genreId: "g-action" },
			{ metadataId: "m-3", genreId: "g-drama" },
			{ metadataId: "m-4", genreId: "g-action" },
		]);
	await insertPlaybackProgress(client(), [
		{ profileId: "profile-1", mediaFileId: "f-1", position: 100, duration: 100, completed: true },
		{ profileId: "profile-1", mediaFileId: "f-2", position: 30, duration: 100, completed: false },
		{ profileId: "profile-2", mediaFileId: "f-3", position: 100, duration: 100, completed: true },
	]);
	await insertUserRatings(client(), [
		{ profileId: "profile-1", metadataId: "m-1", rating: 2 },
		{ profileId: "profile-1", metadataId: "m-2", rating: 0 },
		{ profileId: "profile-2", metadataId: "m-3", rating: 1 },
	]);
}

/** Stream data only the new facets read; the default-facet tests keep their original four titles. */
async function seedStreams(): Promise<void> {
	await insertMetadata(client(), [
		{
			id: "m-5",
			stableKey: "epsilon",
			title: "Epsilon",
			type: "movie",
			releaseDate: "2022-05-01",
			hasPoster: true,
			latestMediaCreatedAt: new Date("2024-01-05T00:00:00.000Z"),
		},
	]);
	await client().insert(schema.movies).values({ id: "movie-5", stableKey: "epsilon", metadataId: "m-5" });
	await insertMediaFiles(client(), [
		{ id: "f-5", libraryId: "lib-1", metadataId: "m-5", movieId: "movie-5", filePath: "/films/epsilon.mkv", fileName: "epsilon.mkv" },
	]);
	await client()
		.insert(schema.mediaFileVideoStreams)
		.values([
			{ mediaFileId: "f-1", index: 0, codecName: "h264", width: 1920, height: 1080 },
			{ mediaFileId: "f-2", index: 0, codecName: "h264", width: 1280, height: 720 },
			{ mediaFileId: "f-3", index: 0, codecName: "hevc", width: 3840, height: 2160 },
			{ mediaFileId: "f-4", index: 0, codecName: "h264", width: 854, height: 480 },
			{ mediaFileId: "f-5", index: 0, codecName: "h264", width: 640, height: 360 },
		]);
	await client()
		.insert(schema.mediaFileAudioStreams)
		.values([
			{ mediaFileId: "f-1", index: 0, codecName: "aac", channels: 2, language: "en" },
			{ mediaFileId: "f-2", index: 0, codecName: "aac", channels: 2, language: "pl" },
			{ mediaFileId: "f-3", index: 0, codecName: "aac", channels: 6, language: "en" },
			{ mediaFileId: "f-3", index: 1, codecName: "aac", channels: 2, language: "de" },
			{ mediaFileId: "f-4", index: 0, codecName: "aac", channels: 2, language: "de" },
			{ mediaFileId: "f-5", index: 0, codecName: "aac", channels: 2, language: "fr" },
		]);
	await client()
		.insert(schema.subtitles)
		.values([
			{ mediaFileId: "f-1", language: "en", format: "srt", type: "external", filePath: "/films/alpha.en.srt" },
			{ mediaFileId: "f-1", language: "PL", format: "srt", type: "external", filePath: "/films/alpha.pl.srt" },
			{ mediaFileId: "f-2", language: "pl", format: "srt", type: "external", filePath: "/archives/beta.pl.srt" },
			{ mediaFileId: "f-3", language: "en", format: "srt", type: "external", filePath: "/films/gamma.en.srt" },
			{ mediaFileId: "f-4", language: "de", format: "srt", type: "external", filePath: "/archives/delta.de.srt" },
			{ mediaFileId: "f-4", language: "fr", format: "srt", type: "external", filePath: "/archives/delta.fr.srt" },
		]);
}

test("GET /v1/metadata/facets counts all default facets for the seeded catalog", async () => {
	signIn();
	await seedProfilesAndCatalog();

	const { status, body } = await get("/v1/metadata/facets", "profile-1");

	expect(status).toBe(200);
	expect(Value.Check(FacetResultsSchema, body)).toBe(true);
	expect(Object.keys(body).toSorted()).toEqual(["decade", "genre", "hasPoster", "library", "rating", "watched"]);
	expect(body.genre).toMatchObject({
		"g-action": { value: "g-action", label: "Action", count: 3 },
		"g-drama": { value: "g-drama", label: "Drama", count: 2 },
	});
	expect(body.decade).toMatchObject({
		"1990": { value: "1990", count: 1 },
		"2000": { value: "2000", count: 1 },
		"2010": { value: "2010", count: 2 },
	});
	expect(body.library).toMatchObject({
		"lib-1": { value: "lib-1", label: "Films", count: 2 },
		"lib-2": { value: "lib-2", label: "Archives", count: 2 },
	});
	expect(body.watched).toMatchObject({
		watched: { value: "watched", count: 1 },
		in_progress: { value: "in_progress", count: 1 },
		unwatched: { value: "unwatched", count: 2 },
	});
	expect(body.rating).toMatchObject({
		liked: { value: "liked", count: 1 },
		disliked: { value: "disliked", count: 1 },
		unrated: { value: "unrated", count: 2 },
	});
	expect(body.hasPoster).toMatchObject({ true: { value: "true", count: 2 }, false: { value: "false", count: 2 } });
});

test("refuses a profile-scoped facet filter when no profile is selected", async () => {
	signIn();
	await seedProfilesAndCatalog();

	const filtered = await get("/v1/metadata/facets?watchedStatus=watched");
	const plain = await get("/v1/metadata/facets");

	expect(filtered.status).toBe(400);
	expect(filtered.body.code).toBe("catalog.profile_required");
	expect(plain.status).toBe(200);
});

test("caps facets reads at the per-route budget", async () => {
	signIn();
	await seedProfilesAndCatalog();
	let lastStatus = 0;
	for (let index = 0; index < 30; index += 1) lastStatus = (await get("/v1/metadata/facets", "profile-1")).status;

	const exceeded = await get("/v1/metadata/facets", "profile-1");

	expect(lastStatus).toBe(200);
	expect(exceeded.status).toBe(429);
	expect(exceeded.body.code).toBe("rate_limit.exceeded");
});

test("selecting a genre keeps the other genre buckets while other filters still apply", async () => {
	signIn();
	await seedProfilesAndCatalog();

	const { status, body } = await get("/v1/metadata/facets?genreIds=g-action&facets=genre", "profile-1");

	expect(status).toBe(200);
	expect(body.genre).toMatchObject({
		"g-action": { count: 3 },
		"g-drama": { count: 2 },
	});
	expect(Object.keys(body.genre ?? {}).toSorted()).toEqual(["g-action", "g-drama"]);

	const posterFiltered = await get("/v1/metadata/facets?genreIds=g-action&hasPoster=true&facets=genre", "profile-1");
	expect(posterFiltered.body.genre).toMatchObject({ "g-action": { count: 2 }, "g-drama": { count: 1 } });
});

test("year and library facets drop their own filters but honour the rest", async () => {
	signIn();
	await seedProfilesAndCatalog();

	const years = await get("/v1/metadata/facets?facets=year&yearFrom=2019", "profile-1");
	const libraries = await get("/v1/metadata/facets?facets=library&libraryIds=lib-1", "profile-1");
	const filtered = await get("/v1/metadata/facets?facets=library&libraryIds=lib-1&hasPoster=true", "profile-1");

	expect(years.status).toBe(200);
	expect(years.body.year).toMatchObject({
		"1999": { value: "1999", count: 1 },
		"2004": { value: "2004", count: 1 },
		"2018": { value: "2018", count: 2 },
	});
	expect(libraries.body.library).toMatchObject({ "lib-1": { count: 2 }, "lib-2": { count: 2 } });
	expect(filtered.body.library).toMatchObject({ "lib-1": { count: 2 } });
	expect(Object.keys(filtered.body.library ?? {})).toEqual(["lib-1"]);
});

test("watched and rating facets use only the active profile", async () => {
	signIn();
	await seedProfilesAndCatalog();

	const first = await get("/v1/metadata/facets?facets=watched,rating", "profile-1");
	const second = await get("/v1/metadata/facets?facets=watched,rating", "profile-2");

	expect(first.body.watched).toMatchObject({ watched: { count: 1 }, in_progress: { count: 1 }, unwatched: { count: 2 } });
	expect(first.body.rating).toMatchObject({ liked: { count: 1 }, disliked: { count: 1 }, unrated: { count: 2 } });
	expect(second.body.watched).toMatchObject({ watched: { count: 1 }, unwatched: { count: 3 } });
	expect(Object.keys(second.body.watched ?? {})).toEqual(["unwatched", "watched"]);
	expect(second.body.rating).toMatchObject({ liked: { count: 1 }, unrated: { count: 3 } });
	expect(Object.keys(second.body.rating ?? {}).toSorted()).toEqual(["liked", "unrated"]);
});

test("last-watched filters are scoped to the active profile", async () => {
	signIn();
	await seedProfilesAndCatalog();
	await insertWatchedHistory(client(), [
		{ id: "h-1", mediaFileId: "f-1", profileId: "profile-1", watchedAt: new Date("2025-02-01T00:00:00.000Z"), isFullWatch: true },
		{ id: "h-2", mediaFileId: "f-3", profileId: "profile-2", watchedAt: new Date("2025-06-01T00:00:00.000Z"), isFullWatch: true },
	]);

	const first = await get("/v1/metadata/facets?facets=genre&lastWatchedFrom=2025-01-01T00%3A00%3A00.000Z", "profile-1");
	const second = await get("/v1/metadata/facets?facets=genre&lastWatchedFrom=2025-01-01T00%3A00%3A00.000Z", "profile-2");

	expect(first.body.genre).toMatchObject({ "g-action": { count: 1 } });
	expect(Object.keys(first.body.genre ?? {})).toEqual(["g-action"]);
	expect(second.body.genre).toMatchObject({ "g-action": { count: 1 }, "g-drama": { count: 1 } });
	expect(Object.keys(second.body.genre ?? {}).toSorted()).toEqual(["g-action", "g-drama"]);
});

test("GET /v1/metadata/facets rejects unknown and excessive facet names", async () => {
	signIn();
	await seedProfilesAndCatalog();

	const unknown = await get("/v1/metadata/facets?facets=bogus", "profile-1");
	const mixed = await get("/v1/metadata/facets?facets=genre,bogus", "profile-1");
	const excessive = await get(`/v1/metadata/facets?facets=${"genre,".repeat(10)}genre`, "profile-1");

	expect(unknown.status).toBe(400);
	expect(unknown.body.code).toBe("validation.invalid_facet");
	expect(unknown.body.params).toEqual({ facet: "bogus" });
	expect(mixed.status).toBe(400);
	expect(mixed.body.code).toBe("validation.invalid_facet");
	expect(excessive.status).toBe(400);
	expect(excessive.body.code).toBe("validation.too_many_facets");
});

test("GET /v1/metadata/facets refuses an anonymous caller", async () => {
	const response = await app.handle(new Request("http://localhost/v1/metadata/facets"));

	expect(response.status).toBe(401);
	expect(((await response.json()) as FacetBody).code).toBe("auth.session_invalid");
});

test("resolution buckets count distinct titles by video-stream height", async () => {
	signIn();
	await seedProfilesAndCatalog();
	await seedStreams();

	const { status, body } = await get("/v1/metadata/facets?facets=resolution", "profile-1");

	expect(status).toBe(200);
	expect(Value.Check(FacetResultsSchema, body)).toBe(true);
	expect(body.resolution).toMatchObject({
		"480p": { value: "480p", count: 1 },
		"720p": { value: "720p", count: 1 },
		"1080p": { value: "1080p", count: 1 },
		"2160p": { value: "2160p", count: 1 },
		other: { value: "other", count: 1 },
	});
	expect(Object.keys(body.resolution ?? {})).toHaveLength(5);
});

test("subtitle and audio language facets count pairs of languages per title", async () => {
	signIn();
	await seedProfilesAndCatalog();
	await seedStreams();

	const { status, body } = await get("/v1/metadata/facets?facets=subtitleLanguage,audioLanguage", "profile-1");

	expect(status).toBe(200);
	expect(body.subtitleLanguage).toMatchObject({ en: { count: 2 }, pl: { count: 2 }, de: { count: 1 }, fr: { count: 1 } });
	expect(body.audioLanguage).toMatchObject({ en: { count: 2 }, de: { count: 2 }, pl: { count: 1 }, fr: { count: 1 } });
});

test("new facets drop their own selection but keep the other filters", async () => {
	signIn();
	await seedProfilesAndCatalog();
	await seedStreams();

	const sameFacet = await get("/v1/metadata/facets?facets=genre&genreIds=g-action", "profile-1");
	const otherFilter = await get("/v1/metadata/facets?facets=resolution&hasPoster=true", "profile-1");
	const watched = await get("/v1/metadata/facets?facets=watched,resolution&watchedStatus=watched", "profile-1");

	expect(sameFacet.body.genre).toMatchObject({ "g-action": { count: 3 }, "g-drama": { count: 2 } });
	expect(Object.keys(otherFilter.body.resolution ?? {}).toSorted()).toEqual(["1080p", "2160p", "other"]);
	expect(otherFilter.body.resolution).toMatchObject({ "1080p": { count: 1 }, "2160p": { count: 1 }, other: { count: 1 } });
	// The watched facet ignores its own filter; resolution still sees it.
	expect(watched.body.watched).toMatchObject({ watched: { count: 1 }, in_progress: { count: 1 }, unwatched: { count: 3 } });
	expect(watched.body.resolution).toMatchObject({ "1080p": { count: 1 } });
	expect(Object.keys(watched.body.resolution ?? {})).toEqual(["1080p"]);
});

test("resolution facet drops its own selection but honours the other filters", async () => {
	signIn();
	await seedProfilesAndCatalog();
	await seedStreams();

	const selected = await get("/v1/metadata/facets?facets=resolution&resolution=1080p", "profile-1");
	const withOther = await get("/v1/metadata/facets?facets=resolution&resolution=1080p&hasPoster=true", "profile-1");

	expect(selected.body.resolution).toMatchObject({
		"480p": { count: 1 },
		"720p": { count: 1 },
		"1080p": { count: 1 },
		"2160p": { count: 1 },
		other: { count: 1 },
	});
	expect(withOther.body.resolution).toMatchObject({ "1080p": { count: 1 }, "2160p": { count: 1 }, other: { count: 1 } });
	expect(Object.keys(withOther.body.resolution ?? {}).toSorted()).toEqual(["1080p", "2160p", "other"]);
});

test("audio language facet drops its own selection but honours the other filters", async () => {
	signIn();
	await seedProfilesAndCatalog();
	await seedStreams();

	const selected = await get("/v1/metadata/facets?facets=audioLanguage&audioLanguage=en", "profile-1");
	const withOther = await get("/v1/metadata/facets?facets=audioLanguage&audioLanguage=en&hasPoster=true", "profile-1");

	expect(selected.body.audioLanguage).toMatchObject({ en: { count: 2 }, de: { count: 2 }, pl: { count: 1 }, fr: { count: 1 } });
	expect(withOther.body.audioLanguage).toMatchObject({ en: { count: 2 }, de: { count: 1 }, fr: { count: 1 } });
	expect(Object.keys(withOther.body.audioLanguage ?? {}).toSorted()).toEqual(["de", "en", "fr"]);
});

test("subtitle language facet drops its own selection but honours the other filters", async () => {
	signIn();
	await seedProfilesAndCatalog();
	await seedStreams();

	const selected = await get("/v1/metadata/facets?facets=subtitleLanguage&subtitleLanguage=pl", "profile-1");
	const withOther = await get("/v1/metadata/facets?facets=subtitleLanguage&subtitleLanguage=pl&hasPoster=true", "profile-1");

	expect(selected.body.subtitleLanguage).toMatchObject({ en: { count: 2 }, pl: { count: 2 }, de: { count: 1 }, fr: { count: 1 } });
	expect(withOther.body.subtitleLanguage).toMatchObject({ en: { count: 2 }, pl: { count: 1 } });
	expect(Object.keys(withOther.body.subtitleLanguage ?? {}).toSorted()).toEqual(["en", "pl"]);
});

test("one stream filter still narrows the other stream facets", async () => {
	signIn();
	await seedProfilesAndCatalog();
	await seedStreams();

	const resolution = await get("/v1/metadata/facets?facets=resolution&audioLanguage=en", "profile-1");
	const audio = await get("/v1/metadata/facets?facets=audioLanguage&subtitleLanguage=pl", "profile-1");

	expect(resolution.body.resolution).toMatchObject({ "1080p": { count: 1 }, "2160p": { count: 1 } });
	expect(Object.keys(resolution.body.resolution ?? {}).toSorted()).toEqual(["1080p", "2160p"]);
	expect(audio.body.audioLanguage).toMatchObject({ en: { count: 1 }, pl: { count: 1 } });
	expect(Object.keys(audio.body.audioLanguage ?? {}).toSorted()).toEqual(["en", "pl"]);
});

test("stream filters do not change whose watch state the watched facet counts", async () => {
	signIn();
	await seedProfilesAndCatalog();
	await seedStreams();
	const path = "/v1/metadata/facets?facets=watched&resolution=1080p&audioLanguage=en&subtitleLanguage=en";

	const first = await get(path, "profile-1");
	const second = await get(path, "profile-2");

	expect(first.body.watched).toMatchObject({ watched: { count: 1 } });
	expect(second.body.watched).toMatchObject({ unwatched: { count: 1 } });
	expect(Object.keys(second.body.watched ?? {})).toEqual(["unwatched"]);
});

test("watched and language facets stay isolated between two profiles", async () => {
	signIn();
	await seedProfilesAndCatalog();
	await seedStreams();

	const first = await get("/v1/metadata/facets?facets=watched,audioLanguage", "profile-1");
	const second = await get("/v1/metadata/facets?facets=watched,audioLanguage", "profile-2");

	expect(first.body.watched).toMatchObject({ watched: { count: 1 }, in_progress: { count: 1 }, unwatched: { count: 3 } });
	expect(second.body.watched).toMatchObject({ watched: { count: 1 }, unwatched: { count: 4 } });
	expect(second.body.audioLanguage).toEqual(first.body.audioLanguage);
});

test("GET /v1/metadata/facets rejects an unknown facet next to the stream names", async () => {
	signIn();
	await seedProfilesAndCatalog();

	const accepted = await get("/v1/metadata/facets?facets=resolution,subtitleLanguage,audioLanguage", "profile-1");
	const rejected = await get("/v1/metadata/facets?facets=resolution,videoQuality", "profile-1");

	expect(accepted.status).toBe(200);
	expect(Object.keys(accepted.body).toSorted()).toEqual(["audioLanguage", "resolution", "subtitleLanguage"]);
	expect(rejected.status).toBe(400);
	expect(rejected.body.code).toBe("validation.invalid_facet");
	expect(rejected.body.params).toEqual({ facet: "videoQuality" });
});

test("catalog invalidation flushes a cached facet body", async () => {
	signIn();
	await seedProfilesAndCatalog();
	const path = "/v1/metadata/facets?facets=genre";

	const initial = await get(path, "profile-1");
	expect(initial.body.genre).toMatchObject({ "g-action": { count: 3 } });

	await client().delete(schema.metadataGenres);
	const cached = await get(path, "profile-1");
	expect(cached.body.genre).toMatchObject({ "g-action": { count: 3 } });

	invalidateResponseBodiesForPathPrefixes(CATALOG_LIST_PATH_PREFIXES);
	// A catalog write clears the facet cache alongside the response bodies (invalidateReadCaches).
	clearDefaultFacetCache();
	const refreshed = await get(path, "profile-1");
	expect(Object.keys(refreshed.body.genre ?? {})).toEqual([]);
});
