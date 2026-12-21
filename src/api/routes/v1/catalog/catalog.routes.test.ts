import { afterEach, beforeEach, expect, test } from "bun:test";

import { type CatalogFilterOptions, CatalogFilterOptionsSchema } from "@reelvault/sdk/common";
import { Value } from "@sinclair/typebox/value";
import { Elysia } from "elysia";

import { responseCacheMiddleware } from "@/api/middleware/cache/response-cache.middleware";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets, rateLimitMiddleware } from "@/api/middleware/http/rate-limit.middleware";
import { requestDedupMiddleware } from "@/api/middleware/http/request-dedup.middleware";
import { librariesRoutes } from "@/api/routes/v1/libraries/libraries.routes";
import { mediaFilesRoutes } from "@/api/routes/v1/media/media-files.routes";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import { insertProfilePolicies, insertProfiles, insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { catalogRoutes } from "./catalog.routes";

const app = new Elysia({ prefix: "/v1" })
	.use(domainErrorsMiddleware)
	.use(rateLimitMiddleware)
	.use(requestDedupMiddleware)
	.use(responseCacheMiddleware)
	.use(catalogRoutes)
	.use(mediaFilesRoutes)
	.use(librariesRoutes);
const { client } = useTestDatabase();
const stubs: MethodStub[] = [];

/** The route cache is process-wide, so a test must not read a body another test filled it with. */
beforeEach(() => {
	clearRateLimitBuckets();
	invalidateResponseBodies();
	profilesRepository.invalidateCached("profile-kids");
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	invalidateResponseBodies();
	clearRateLimitBuckets();
	profilesRepository.invalidateCached("profile-kids");
});

async function seedCatalog(): Promise<void> {
	const db = client();
	await db.insert(schema.libraries).values([
		{ id: "lib-1", name: "Films", type: "movies" },
		{ id: "lib-2", name: "Archives", type: "movies" },
	]);
	await db.insert(schema.genres).values([
		{ id: "g-action", stableKey: "action", name: "Action" },
		{ id: "g-drama", stableKey: "drama", name: "Drama" },
	]);
	await db.insert(schema.metadata).values([
		{
			id: "m-1",
			stableKey: "alpha",
			title: "Alpha",
			type: "movie",
			releaseDate: "1999-05-01",
			status: "Released",
			ratingValue: 7.5,
			contentRating: "G",
		},
		{
			id: "m-2",
			stableKey: "beta",
			title: "Beta",
			type: "movie",
			releaseDate: "2004-08-12",
			status: "Released",
			ratingValue: 9,
			contentRating: "R",
		},
		{ id: "m-3", stableKey: "gamma", title: "Gamma", type: "movie", releaseDate: "2018-03-02", status: "Ended" },
	]);
	await db.insert(schema.movies).values([
		{ id: "movie-1", stableKey: "alpha", metadataId: "m-1" },
		{ id: "movie-2", stableKey: "beta", metadataId: "m-2" },
		{ id: "movie-3", stableKey: "gamma", metadataId: "m-3" },
	]);
	await db.insert(schema.metadataGenres).values([
		{ metadataId: "m-1", genreId: "g-action" },
		{ metadataId: "m-2", genreId: "g-drama" },
		{ metadataId: "m-3", genreId: "g-action" },
		{ metadataId: "m-3", genreId: "g-drama" },
	]);
	await db.insert(schema.mediaFiles).values([
		{ id: "f-1", libraryId: "lib-1", metadataId: "m-1", movieId: "movie-1", filePath: "/films/alpha.mkv", fileName: "alpha.mkv" },
		{ id: "f-2", libraryId: "lib-1", metadataId: "m-1", movieId: "movie-1", filePath: "/films/alpha-2.mkv", fileName: "alpha-2.mkv" },
		{ id: "f-3", libraryId: "lib-2", metadataId: "m-2", movieId: "movie-2", filePath: "/archives/beta.mkv", fileName: "beta.mkv" },
		{ id: "f-4", libraryId: "lib-2", metadataId: "m-3", movieId: "movie-3", filePath: "/archives/gamma.mkv", fileName: "gamma.mkv" },
	]);
	await db.insert(schema.mediaFileVideoStreams).values([
		{ mediaFileId: "f-1", index: 0, codecName: "h264", width: 1920, height: 1080 },
		{ mediaFileId: "f-2", index: 0, codecName: "h264", width: 1920, height: 1080 },
		{ mediaFileId: "f-3", index: 0, codecName: "vp9", width: 1280, height: 720, colorTransfer: "arib-std-b67" },
		{ mediaFileId: "f-4", index: 0, codecName: "hevc", width: 3840, height: 2160, colorTransfer: "smpte2084", doviProfile: 5 },
	]);
	await db.insert(schema.mediaFileAudioStreams).values([
		{ mediaFileId: "f-1", index: 0, codecName: "aac", channels: 2, language: "eng" },
		{ mediaFileId: "f-3", index: 0, codecName: "flac", channels: 2, language: "de" },
	]);
	await db.insert(schema.subtitles).values([
		{ id: "s-1", mediaFileId: "f-1", language: "eng", format: "srt", filePath: "/films/alpha.srt" },
		{ id: "s-2", mediaFileId: "f-3", language: "de", format: "srt", filePath: "/archives/beta.srt" },
	]);
}

/** Heights that fall inside a bucket rather than on its canonical boundary. */
async function seedResolutionBoundaries(): Promise<void> {
	const db = client();
	await db.insert(schema.metadata).values([
		{ id: "m-4", stableKey: "delta", title: "Delta", type: "movie", releaseDate: "2020-01-01" },
		{ id: "m-5", stableKey: "epsilon", title: "Epsilon", type: "movie", releaseDate: "2021-01-01" },
		{ id: "m-6", stableKey: "zeta", title: "Zeta", type: "movie", releaseDate: "2022-01-01" },
		{ id: "m-7", stableKey: "eta", title: "Eta", type: "movie", releaseDate: "2023-01-01" },
	]);
	await db.insert(schema.movies).values([
		{ id: "movie-4", stableKey: "delta", metadataId: "m-4" },
		{ id: "movie-5", stableKey: "epsilon", metadataId: "m-5" },
		{ id: "movie-6", stableKey: "zeta", metadataId: "m-6" },
		{ id: "movie-7", stableKey: "eta", metadataId: "m-7" },
	]);
	await db.insert(schema.mediaFiles).values([
		{ id: "f-5", libraryId: "lib-1", metadataId: "m-4", movieId: "movie-4", filePath: "/films/delta.mkv", fileName: "delta.mkv" },
		{ id: "f-6", libraryId: "lib-1", metadataId: "m-5", movieId: "movie-5", filePath: "/films/epsilon.mkv", fileName: "epsilon.mkv" },
		{ id: "f-7", libraryId: "lib-2", metadataId: "m-6", movieId: "movie-6", filePath: "/archives/zeta.mkv", fileName: "zeta.mkv" },
		{ id: "f-8", libraryId: "lib-2", metadataId: "m-7", movieId: "movie-7", filePath: "/archives/eta.mkv", fileName: "eta.mkv" },
	]);
	await db.insert(schema.mediaFileVideoStreams).values([
		{ mediaFileId: "f-5", index: 0, codecName: "h264", width: 1024, height: 576 },
		{ mediaFileId: "f-6", index: 0, codecName: "h264", width: 2560, height: 1440 },
		{ mediaFileId: "f-7", index: 0, codecName: "hevc", width: 7680, height: 4320 },
		{ mediaFileId: "f-8", index: 0, codecName: "h264", width: 640, height: 400 },
	]);
}

function optionsRequest(authorization = "Bearer first"): Request {
	return new Request("http://localhost/v1/metadata/filter-options", { headers: { authorization } });
}

test("filter options validate against the SDK contract and reflect the seeded catalog", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await seedCatalog();

	const response = await app.handle(optionsRequest());
	const body = (await response.json()) as CatalogFilterOptions;

	expect(response.status).toBe(200);
	expect(Value.Check(CatalogFilterOptionsSchema, body)).toBe(true);
	expect(body.genres).toEqual([
		{ value: "g-action", label: "Action", count: 2 },
		{ value: "g-drama", label: "Drama", count: 2 },
	]);
	expect(body.libraries).toEqual([
		{ id: "lib-2", name: "Archives", count: 2 },
		{ id: "lib-1", name: "Films", count: 1 },
	]);
	expect(body.years).toEqual({ min: 1999, max: 2018 });
	expect(body.decades).toEqual([1990, 2000, 2010]);
	expect(body.resolutions).toEqual([
		{ value: "1080p", count: 1 },
		{ value: "2160p", count: 1 },
		{ value: "720p", count: 1 },
	]);
	expect(body.hdr).toEqual([
		{ value: "dolby_vision", label: "Dolby Vision", count: 1 },
		{ value: "hdr10", label: "HDR10", count: 1 },
		{ value: "hlg", label: "HLG", count: 1 },
		{ value: "sdr", label: "SDR", count: 1 },
	]);
	expect(body.videoCodecs).toEqual([
		{ value: "h264", count: 1 },
		{ value: "hevc", count: 1 },
		{ value: "vp9", count: 1 },
	]);
	expect(body.audioCodecs).toEqual([
		{ value: "aac", count: 1 },
		{ value: "flac", count: 1 },
	]);
	expect(body.audioLanguages).toEqual([
		{ value: "de", count: 1 },
		{ value: "eng", count: 1 },
	]);
	expect(body.subtitleLanguages).toEqual([
		{ value: "de", count: 1 },
		{ value: "eng", count: 1 },
	]);
	expect(body.statuses).toEqual([
		{ value: "Ended", count: 1 },
		{ value: "Released", count: 2 },
	]);
	expect(body.ratings).toEqual({ min: 7.5, max: 9 });
});

test("filter options apply the active profile rating ceiling only to the ratings range", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await seedCatalog();
	await insertUsers(client(), { id: "user-1", name: "User", email: "user@example.com", emailVerified: true });
	await insertProfilePolicies(client(), {
		id: "policy-kids",
		name: "Kids",
		rules: { "content.restrictRatings": true, "content.allowedRatings": ["G"], "content.includeUnrated": false },
	});
	await insertProfiles(client(), { id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });

	const response = await app.handle(
		new Request("http://localhost/v1/metadata/filter-options", {
			headers: { authorization: "Bearer first", "x-profile-id": "profile-kids" },
		}),
	);
	const body = (await response.json()) as CatalogFilterOptions;

	expect(response.status).toBe(200);
	expect(body.ratings).toEqual({ min: 7.5, max: 7.5 });
	expect(body.years).toEqual({ min: 1999, max: 2018 });
	expect(body.genres).toEqual([
		{ value: "g-action", label: "Action", count: 2 },
		{ value: "g-drama", label: "Drama", count: 2 },
	]);
});

test("filter options with groups=genres return only the genres block", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await seedCatalog();

	const response = await app.handle(
		new Request("http://localhost/v1/metadata/filter-options?groups=genres", { headers: { authorization: "Bearer first" } }),
	);
	const body = (await response.json()) as Record<string, unknown>;

	expect(response.status).toBe(200);
	expect(Object.keys(body)).toEqual(["genres"]);
	expect(body.genres).toEqual([
		{ value: "g-action", label: "Action", count: 2 },
		{ value: "g-drama", label: "Drama", count: 2 },
	]);
});

test("filter options with repeated groups return only the requested blocks", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await seedCatalog();

	const response = await app.handle(
		new Request("http://localhost/v1/metadata/filter-options?groups=genres&groups=years", { headers: { authorization: "Bearer first" } }),
	);
	const body = (await response.json()) as Record<string, unknown>;

	expect(response.status).toBe(200);
	expect(Object.keys(body).toSorted()).toEqual(["genres", "years"]);
	expect(body.years).toEqual({ min: 1999, max: 2018 });
});

test("filter options without groups return every block", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await seedCatalog();

	const response = await app.handle(optionsRequest());
	const body = (await response.json()) as Record<string, unknown>;

	expect(response.status).toBe(200);
	expect(Object.keys(body).toSorted()).toEqual([
		"audioCodecs",
		"audioLanguages",
		"decades",
		"genres",
		"hdr",
		"libraries",
		"ratings",
		"resolutions",
		"statuses",
		"subtitleLanguages",
		"updatedAt",
		"videoCodecs",
		"years",
	]);
});

test("filter options refuse an unknown group name", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await app.handle(
		new Request("http://localhost/v1/metadata/filter-options?groups=bogus", { headers: { authorization: "Bearer first" } }),
	);
	const body = (await response.json()) as { code: string };

	expect(response.status).toBe(400);
	expect(body.code).toBe("validation.invalid_filter_group");
});

test("filter options refuse an anonymous caller", async () => {
	const response = await app.handle(new Request("http://localhost/v1/metadata/filter-options"));

	expect(response.status).toBe(401);
	expect(await response.json()).toMatchObject({ code: "auth.session_invalid" });
});

test("caps filter-options reads at the per-route budget", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await seedCatalog();
	let lastStatus = 0;
	for (let index = 0; index < 30; index += 1) lastStatus = (await app.handle(optionsRequest())).status;

	const exceeded = await app.handle(optionsRequest());

	expect(lastStatus).toBe(200);
	expect(exceeded.status).toBe(429);
	expect(await exceeded.json()).toMatchObject({ code: "rate_limit.exceeded" });
});

test("a second caller receives the global filter options cached by the first caller", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await seedCatalog();

	const first = await app.handle(optionsRequest("Bearer first"));
	expect(((await first.json()) as CatalogFilterOptions).genres).toEqual([
		{ value: "g-action", label: "Action", count: 2 },
		{ value: "g-drama", label: "Drama", count: 2 },
	]);

	await client().delete(schema.metadataGenres);

	// The values are global and depend only on catalog content, so the second caller is served
	// the values the first caller computed; a direct row delete bypasses the invalidation a write would do.
	const second = await app.handle(optionsRequest("Bearer second"));
	expect(((await second.json()) as CatalogFilterOptions).genres).toEqual([
		{ value: "g-action", label: "Action", count: 2 },
		{ value: "g-drama", label: "Drama", count: 2 },
	]);
});

test("every reported resolution option filters to the files in that bucket", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await seedCatalog();
	await seedResolutionBoundaries();

	const options = (await (await app.handle(optionsRequest())).json()) as CatalogFilterOptions;
	expect(options.resolutions.map((option) => option.value)).toEqual(["1080p", "2160p", "480p", "720p", "other"]);

	const expectedFileIds: Record<string, string[]> = {
		"1080p": ["f-1", "f-2", "f-6"],
		"2160p": ["f-4", "f-7"],
		"480p": ["f-5"],
		"720p": ["f-3"],
		other: ["f-8"],
	};
	for (const { value } of options.resolutions) {
		const response = await app.handle(
			new Request(`http://localhost/v1/media-files/?resolution=${value}&limit=50`, {
				headers: { authorization: "Bearer first" },
			}),
		);
		expect(response.status).toBe(200);
		const page = (await response.json()) as { data: Array<{ id: string }> };
		expect(page.data.map((file) => file.id).toSorted()).toEqual(expectedFileIds[value] ?? []);
	}
});

test("a library rename invalidates the cached filter options", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	await client()
		.insert(schema.users)
		.values({ id: "admin-1", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" });
	await seedCatalog();

	const before = (await (await app.handle(optionsRequest("Bearer admin"))).json()) as CatalogFilterOptions;
	expect(before.libraries).toEqual([
		{ id: "lib-2", name: "Archives", count: 2 },
		{ id: "lib-1", name: "Films", count: 1 },
	]);

	const updated = await app.handle(
		new Request("http://localhost/v1/libraries/lib-1", {
			method: "PATCH",
			headers: { authorization: "Bearer admin", "content-type": "application/json" },
			body: JSON.stringify({ name: "Renamed Films" }),
		}),
	);
	expect(updated.status).toBe(200);

	// The rename marks the global values stale: a reader may still serve the stale values while one
	// background refresh runs, so poll with fresh callers until the refreshed values are served.
	let after = (await (await app.handle(optionsRequest("Bearer admin"))).json()) as CatalogFilterOptions;
	for (let attempt = 0; attempt < 20; attempt++) {
		if (after.libraries.some((library) => library.name === "Renamed Films")) break;
		await Bun.sleep(5);
		after = (await (await app.handle(optionsRequest(`Bearer admin-poll-${attempt}`))).json()) as CatalogFilterOptions;
	}
	expect(after.libraries).toEqual([
		{ id: "lib-2", name: "Archives", count: 2 },
		{ id: "lib-1", name: "Renamed Films", count: 1 },
	]);
});
