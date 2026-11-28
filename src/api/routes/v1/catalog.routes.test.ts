import { afterEach, beforeEach, expect, test } from "bun:test";
import { type CatalogFilterOptions, CatalogFilterOptionsSchema } from "@reelvault/sdk/common";
import { Value } from "@sinclair/typebox/value";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/domain-errors.middleware";
import { requestDedupMiddleware } from "@/api/middleware/request-dedup.middleware";
import { responseCacheMiddleware } from "@/api/middleware/response-cache.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { invalidateResponseBodies } from "@/utils/response-body.cache";
import { stubSignedInSession } from "../../../../tests/helpers/better-auth-session.helper";
import type { MethodStub } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { catalogRoutes } from "./catalog.routes";

const app = new Elysia({ prefix: "/v1" })
	.use(domainErrorsMiddleware)
	.use(requestDedupMiddleware)
	.use(responseCacheMiddleware)
	.use(catalogRoutes);
const { client } = useTestDatabase();
const stubs: MethodStub[] = [];

/** The route cache is process-wide, so a test must not read a body another test filled it with. */
beforeEach(() => {
	invalidateResponseBodies();
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	invalidateResponseBodies();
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
		{ id: "m-1", stableKey: "alpha", title: "Alpha", type: "movie", releaseDate: "1999-05-01", status: "Released", ratingValue: 7.5 },
		{ id: "m-2", stableKey: "beta", title: "Beta", type: "movie", releaseDate: "2004-08-12", status: "Released", ratingValue: 9 },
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

function optionsRequest(authorization = "Bearer first"): Request {
	return new Request("http://localhost/v1/catalog/filter-options", { headers: { authorization } });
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

test("filter options refuse an anonymous caller", async () => {
	const response = await app.handle(new Request("http://localhost/v1/catalog/filter-options"));

	expect(response.status).toBe(401);
	expect(await response.json()).toMatchObject({ code: "auth.session_invalid" });
});

test("a second caller never receives options cached by the first caller", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await seedCatalog();

	const first = await app.handle(optionsRequest("Bearer first"));
	expect(((await first.json()) as CatalogFilterOptions).genres).toEqual([
		{ value: "g-action", label: "Action", count: 2 },
		{ value: "g-drama", label: "Drama", count: 2 },
	]);

	await client().delete(schema.metadataGenres);

	const second = await app.handle(optionsRequest("Bearer second"));
	expect(((await second.json()) as CatalogFilterOptions).genres).toEqual([]);
});
