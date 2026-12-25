import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { episodeNeighborsRoutes } from "@/api/routes/v1/catalog/episode-neighbors.routes";
import { meSeriesRoutes } from "@/api/routes/v1/users/me-series.routes";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { refreshMediaSummaries } from "@/repositories/catalog/metadata/media-summaries.writer";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { apiKeysService } from "@/services/admin/access/api-keys.service";
import { metadataRefreshWorker } from "@/workers/definitions/metadata/metadata-refresh.worker";
import { workerService } from "@/workers/worker.service";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import {
	insertCollections,
	insertCompanies,
	insertDefaultList,
	insertEpisodes,
	insertGenres,
	insertKeywords,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertMetadataCast,
	insertMetadataProviders,
	insertMovies,
	insertPeople,
	insertProfilePolicies,
	insertProfiles,
	insertProviders,
	insertSeasons,
	insertUsers,
} from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { metadataRoutes } from "./metadata.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(metadataRoutes).use(meSeriesRoutes).use(episodeNeighborsRoutes);
const { client, sqlite } = useTestDatabase();
const stubs: MethodStub[] = [];

function signIn(userId = "user-1", role = "user"): void {
	stubs.push(stubSignedInSession(userId, role));
}

function restoreStubs(): void {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
}

async function seedViewerProfile(): Promise<void> {
	await insertUsers(client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Ann" });
	await profilePreferencesRepository.reset({ profileId: "profile-1" });
}

afterAll(() => clearRateLimitBuckets());
afterEach(restoreStubs);

beforeEach(async () => {
	clearRateLimitBuckets();
	await seedViewerProfile();
	await insertLibraries(client(), { id: "lib-tv", name: "TV", type: "tv_shows" });
	await insertMetadata(client(), { id: "show-1", stableKey: "show-1", title: "Show", type: "tv_show", releaseDate: "2026-01-01" });
	await insertSeasons(client(), { id: "season-1", stableKey: "season-1", metadataId: "show-1", seasonNumber: 1 });
	const episodes = ["e-1", "e-2", "e-3", "e-4", "e-5", "e-6"];
	await insertEpisodes(
		client(),
		episodes.map((id, index) => ({ id, stableKey: id, seasonId: "season-1", episodeNumber: index + 1, title: `Episode ${index + 1}` })),
	);
	await insertMediaFiles(
		client(),
		episodes.map((id, index) => ({
			id: `mf-${index + 1}`,
			libraryId: "lib-tv",
			metadataId: "show-1",
			episodeId: id,
			filePath: `/tv/e${index + 1}.mkv`,
			fileName: `e${index + 1}.mkv`,
		})),
	);
});

function upNextRequest(metadataId: string, query = "", profileId = "profile-1"): Request {
	return new Request(`http://localhost/me/series/${metadataId}/up-next${query}`, {
		headers: { authorization: "Bearer test", "x-profile-id": profileId },
	});
}

const HIDDEN_SHOW_ERROR = { code: "entity.not_found", params: { entityType: "Metadata", entityId: "show-r" } };
const MISSING_SHOW_ERROR = { code: "entity.not_found", params: { entityType: "Metadata", entityId: "show-missing" } };
const KIDS_POLICY_RULES = {
	"content.restrictRatings": true,
	"content.allowedRatings": ["G", "PG"],
	"content.includeUnrated": false,
};

async function insertKidsProfile(): Promise<void> {
	await insertProfilePolicies(client(), { id: "policy-kids", name: "Kids", rules: KIDS_POLICY_RULES });
	await insertProfiles(client(), { id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });
}

async function insertRatedShow(id: string, rating: string): Promise<void> {
	await insertMetadata(client(), {
		id,
		stableKey: id,
		title: id,
		type: "tv_show",
		releaseDate: "2026-01-01",
		contentRating: rating,
	});
	await insertSeasons(client(), { id: `season-${id}`, stableKey: `season-${id}`, metadataId: id, seasonNumber: 1 });
	await insertEpisodes(client(), {
		id: `e-${id}`,
		stableKey: `e-${id}`,
		seasonId: `season-${id}`,
		episodeNumber: 1,
		title: "Episode",
	});
	await insertMediaFiles(client(), {
		id: `mf-${id}`,
		libraryId: "lib-tv",
		metadataId: id,
		episodeId: `e-${id}`,
		filePath: `/tv/${id}.mkv`,
		fileName: `${id}.mkv`,
	});
}

test("POST /metadata answers 201 with the created title", async () => {
	signIn("user-1", "admin");

	const response = await app.handle(
		new Request("http://localhost/metadata", {
			method: "POST",
			headers: { authorization: "Bearer test", "content-type": "application/json" },
			body: JSON.stringify({ title: "Created", type: "movie", releaseDate: "2026-01-01" }),
		}),
	);

	expect(response.status).toBe(201);
	expect(await response.json()).toMatchObject({ title: "Created", type: "movie" });
});

test("the metadata list refuses the profile-scoped lastWatchedAt sort", async () => {
	signIn();

	const response = await app.handle(
		new Request("http://localhost/metadata?sortBy=lastWatchedAt", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_request" });
});

function listRequest(query: string): Request {
	return new Request(`http://localhost/metadata?${query}`, {
		headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
	});
}

/** A second series sharing show-1's genre, so it is show-1's similar title. */
async function seedSimilarShow(): Promise<void> {
	await insertGenres(client(), { id: "genre-drama", stableKey: "genre-drama", name: "Drama" });
	await insertMetadata(client(), { id: "show-2", stableKey: "show-2", title: "Other Show", type: "tv_show", releaseDate: "2026-01-01" });
	await client()
		.insert(schema.metadataGenres)
		.values([
			{ metadataId: "show-1", genreId: "genre-drama" },
			{ metadataId: "show-2", genreId: "genre-drama" },
		]);
}

function similarRequest(query = ""): Request {
	return new Request(`http://localhost/metadata/show-1/similar${query}`, {
		headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
	});
}

/** A poster and a backdrop on the similar title. */
async function seedSimilarShowImages(): Promise<void> {
	const kinds = ["poster", "backdrop"] as const;
	await client()
		.insert(schema.images)
		.values(
			kinds.map((kind) => ({
				id: `img-show-2-${kind}`,
				stableKey: `img-show-2-${kind}`,
				localPath: `/img/${kind}.jpg`,
				contentType: "image/jpeg",
			})),
		);
	await client()
		.insert(schema.metadataImages)
		.values(kinds.map((kind) => ({ metadataId: "show-2", imageId: `img-show-2-${kind}`, imageType: kind })));
}

test("the metadata list adds the profile's watch state to the requested rows with include=state", async () => {
	signIn();
	await insertDefaultList(client(), { profileId: "profile-1", metadataId: "show-1" });

	const response = await app.handle(listRequest("metadataIds=show-1&fields=id&include=state"));

	expect(response.status).toBe(200);
	const body = (await response.json()) as {
		data: Array<{ id: string; state?: { inDefaultList: boolean; status: string; progressPercent: number | null } }>;
	};
	expect(body.data[0]).toMatchObject({ id: "show-1", state: { inDefaultList: true, status: "unwatched", progressPercent: null } });
});

test("the metadata list leaves state out unless it is asked for", async () => {
	signIn();
	await refreshMediaSummaries(["show-1"]);

	const response = await app.handle(listRequest("metadataIds=show-1&fields=id"));

	const body = (await response.json()) as { data: Array<Record<string, unknown>> };
	expect(body.data[0]?.id).toBe("show-1");
	expect(body.data[0]).not.toHaveProperty("state");
});

test("the metadata list refuses an unknown include name", async () => {
	signIn();

	const response = await app.handle(listRequest("include=secrets"));

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_include" });
});

test("the similar list adds the profile's watch state with include=state", async () => {
	signIn();
	await seedSimilarShow();
	await insertDefaultList(client(), { profileId: "profile-1", metadataId: "show-2" });

	const response = await app.handle(similarRequest("?fields=id,title&include=state"));

	expect(response.status).toBe(200);
	const body = (await response.json()) as {
		data: Array<{ id: string; title: string; state?: { inDefaultList: boolean; status: string; progressPercent: number | null } }>;
	};
	expect(body.data.map((row) => row.id)).toEqual(["show-2"]);
	expect(body.data[0]?.title).toBe("Other Show");
	expect(body.data[0]?.state).toEqual({ inDefaultList: true, status: "unwatched", progressPercent: null });
});

test("the similar list leaves state out unless it is asked for", async () => {
	signIn();
	await seedSimilarShow();

	const response = await app.handle(similarRequest());

	expect(response.status).toBe(200);
	const body = (await response.json()) as { data: Array<Record<string, unknown>> };
	expect(body.data.map((row) => row.id)).toEqual(["show-2"]);
	expect(body.data[0]?.title).toBe("Other Show");
	expect(body.data[0]).not.toHaveProperty("state");
});

test("the similar list keeps only the requested image kinds", async () => {
	signIn();
	await seedSimilarShow();
	await seedSimilarShowImages();

	const allResponse = await app.handle(similarRequest());
	const posterResponse = await app.handle(similarRequest("?imageTypes=poster"));

	expect({ allStatus: allResponse.status, posterStatus: posterResponse.status }).toEqual({ allStatus: 200, posterStatus: 200 });
	const allBody = (await allResponse.json()) as { data: Array<{ images?: Array<{ imageType: string }> }> };
	const posterBody = (await posterResponse.json()) as { data: Array<{ images?: Array<{ imageType: string }> }> };
	expect({
		allKinds: allBody.data[0]?.images?.map((image) => image.imageType).toSorted(),
		posterKinds: posterBody.data[0]?.images?.map((image) => image.imageType),
	}).toEqual({ allKinds: ["backdrop", "poster"], posterKinds: ["poster"] });
});

test("the similar list refuses an unknown image kind", async () => {
	signIn();
	await seedSimilarShow();

	const response = await app.handle(similarRequest("?imageTypes=banner"));

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_image_type" });
});

function titleRequest(query: string): Request {
	return new Request(`http://localhost/metadata/show-1?${query}`, {
		headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
	});
}

test("a single title carries the profile's watch state when state is requested", async () => {
	signIn();

	const response = await app.handle(titleRequest("fields=id&include=state"));

	expect(response.status).toBe(200);
	const body = (await response.json()) as {
		id: string;
		state?: { inDefaultList: boolean; status: string; progressPercent: number | null };
	};
	expect(body.id).toBe("show-1");
	expect(body.state?.inDefaultList).toBe(false);
	expect(body.state?.status).toBe("unwatched");
	expect(body.state?.progressPercent).toBeNull();
});

async function readTitleFields(query: string): Promise<{ status: number; body: Record<string, unknown> }> {
	const response = await app.handle(titleRequest(query));

	return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

test("a single title leaves state out unless it is asked for", async () => {
	signIn();

	const { status, body } = await readTitleFields("fields=id");

	expect(status).toBe(200);
	expect(body.id).toBe("show-1");
	expect(body).not.toHaveProperty("state");
});

test("a single title carries the actions the caller may run when actions is requested", async () => {
	signIn();

	const response = await app.handle(titleRequest("fields=id&include=actions"));

	expect(response.status).toBe(200);
	const body = (await response.json()) as { id: string; actions?: { play: { allowed: boolean } } };
	expect(body.id).toBe("show-1");
	expect(body.actions?.play).toEqual({ allowed: true });
});

test("a single title leaves actions out unless it is asked for", async () => {
	signIn();

	const response = await app.handle(titleRequest("fields=id"));

	expect(response.status).toBe(200);
	const body = (await response.json()) as Record<string, unknown>;
	expect(body.id).toBe("show-1");
	expect(body).not.toHaveProperty("actions");
});

test("a single title carries watch state and actions when both are requested", async () => {
	signIn();

	const response = await app.handle(titleRequest("fields=id&include=state,actions"));

	expect(response.status).toBe(200);
	const body = (await response.json()) as {
		id: string;
		state?: { inDefaultList: boolean; status: string; progressPercent: number | null };
		actions?: { play: { allowed: boolean } };
	};
	expect(body.id).toBe("show-1");
	expect(body.state?.inDefaultList).toBe(false);
	expect(body.state?.status).toBe("unwatched");
	expect(body.state?.progressPercent).toBeNull();
	expect(body.actions?.play).toEqual({ allowed: true });
});

/** One genre, company, keyword, cast credit, poster, collection and provider link on show-1. */
async function seedTitleRelations(): Promise<void> {
	await insertGenres(client(), { id: "genre-drama", stableKey: "genre-drama", name: "Drama" });
	await client().insert(schema.metadataGenres).values({ metadataId: "show-1", genreId: "genre-drama" });
	await insertCompanies(client(), { id: "company-studio", stableKey: "company-studio", name: "Studio" });
	await client().insert(schema.metadataCompanies).values({ metadataId: "show-1", companyId: "company-studio" });
	await insertKeywords(client(), { id: "keyword-reunion", stableKey: "keyword-reunion", name: "reunion" });
	await client().insert(schema.metadataKeywords).values({ metadataId: "show-1", keywordId: "keyword-reunion" });
	await insertPeople(client(), { id: "person-lead", stableKey: "person-lead", name: "Lead Actor" });
	await insertMetadataCast(client(), { metadataId: "show-1", personId: "person-lead", role: "Lead", character: "Hero", sortOrder: 1 });
	await client()
		.insert(schema.images)
		.values({ id: "img-poster", stableKey: "img-poster", localPath: "/img/poster.jpg", contentType: "image/jpeg" });
	await client().insert(schema.metadataImages).values({ metadataId: "show-1", imageId: "img-poster", imageType: "poster" });
	await insertCollections(client(), { id: "collection-saga", stableKey: "collection-saga", name: "Saga" });
	await client().insert(schema.metadataCollections).values({ metadataId: "show-1", collectionId: "collection-saga", sortOrder: 1 });
	await insertProviders(client(), { id: "provider-tmdb", stableKey: "tmdb", name: "tmdb", entityType: "tv_show", externalId: "42" });
	await insertMetadataProviders(client(), { metadataId: "show-1", providerId: "provider-tmdb" });
}

test("a single title answers with only its core fields by default", async () => {
	signIn();
	await seedTitleRelations();

	const response = await app.handle(titleRequest(""));

	expect(response.status).toBe(200);
	const body = (await response.json()) as Record<string, unknown>;
	expect(body.title).toBe("Show");
	expect(Object.keys(body).toSorted()).toEqual([
		"contentRating",
		"createdAt",
		"id",
		"latestMediaCreatedAt",
		"newContent",
		"originCountry",
		"originalTitle",
		"overview",
		"releaseDate",
		"runtimeSeconds",
		"status",
		"tagline",
		"title",
		"type",
		"updatedAt",
	]);
});

test("the metadata list answers with only the core fields by default", async () => {
	signIn();
	await seedTitleRelations();

	const response = await app.handle(listRequest("metadataIds=show-1"));

	expect(response.status).toBe(200);
	const body = (await response.json()) as { data: Array<Record<string, unknown>> };
	expect(body.data[0]?.title).toBe("Show");
	expect(Object.keys(body.data[0] ?? {}).toSorted()).toEqual([
		"contentRating",
		"createdAt",
		"id",
		"latestMediaCreatedAt",
		"newContent",
		"originCountry",
		"originalTitle",
		"overview",
		"releaseDate",
		"runtimeSeconds",
		"status",
		"tagline",
		"title",
		"type",
		"updatedAt",
	]);
});

test("the metadata list adds only the images fragment when images is requested", async () => {
	signIn();
	await seedTitleRelations();

	const response = await app.handle(listRequest("metadataIds=show-1&include=images"));

	expect(response.status).toBe(200);
	const body = (await response.json()) as {
		data: Array<{ images?: Array<{ imageType: string; data: { id: string } | null }> }>;
	};
	expect(body.data[0]?.images?.map((image) => image.imageType)).toEqual(["poster"]);
	expect(body.data[0]?.images?.map((image) => image.data?.id)).toEqual(["img-poster"]);
	expect(body.data[0]).not.toHaveProperty("genres");
});

test("the metadata list adds only the genres fragment when genres is requested", async () => {
	signIn();
	await seedTitleRelations();

	const response = await app.handle(listRequest("metadataIds=show-1&include=genres"));

	expect(response.status).toBe(200);
	const body = (await response.json()) as { data: Array<{ genres?: Array<{ name: string }> }> };
	expect(body.data[0]?.genres?.map((genre) => genre.name)).toEqual(["Drama"]);
	expect(body.data[0]).not.toHaveProperty("images");
});

test("the metadata list adds the caller's actions when actions is requested", async () => {
	signIn();
	await seedTitleRelations();

	const response = await app.handle(listRequest("metadataIds=show-1&include=actions"));

	expect(response.status).toBe(200);
	const body = (await response.json()) as { data: Array<{ actions?: { play: { allowed: boolean } } }> };
	expect(body.data[0]?.actions?.play).toEqual({ allowed: true });
	expect(body.data[0]).not.toHaveProperty("genres");
	expect(body.data[0]).not.toHaveProperty("images");
});

test("a single title adds only the attribute group its include value names", async () => {
	signIn();
	await seedTitleRelations();

	const genres = (await (await app.handle(titleRequest("include=genres"))).json()) as {
		genres?: Array<{ name: string }>;
		companies?: unknown;
	};
	expect(genres.genres?.map((genre) => genre.name)).toEqual(["Drama"]);
	expect(genres).not.toHaveProperty("companies");

	const companies = (await (await app.handle(titleRequest("include=companies"))).json()) as {
		companies?: Array<{ name: string }>;
		genres?: unknown;
	};
	expect(companies.companies?.map((company) => company.name)).toEqual(["Studio"]);
	expect(companies).not.toHaveProperty("genres");

	const keywords = (await (await app.handle(titleRequest("include=keywords"))).json()) as {
		keywords?: Array<{ name: string }>;
	};
	expect(keywords.keywords?.map((keyword) => keyword.name)).toEqual(["reunion"]);

	const cast = (await (await app.handle(titleRequest("include=cast"))).json()) as {
		cast?: Array<{ role: string; character: string | null }>;
	};
	expect(cast.cast?.map((credit) => ({ role: credit.role, character: credit.character }))).toEqual([{ role: "Lead", character: "Hero" }]);

	const images = (await (await app.handle(titleRequest("include=images"))).json()) as {
		images?: Array<{ imageType: string; data: { id: string } | null }>;
	};
	expect(images.images?.map((image) => image.imageType)).toEqual(["poster"]);
	expect(images.images?.map((image) => image.data?.id)).toEqual(["img-poster"]);
});

test("a single title adds its collection, seasons, media files, similar titles and external ids when requested", async () => {
	signIn();
	await seedTitleRelations();
	await insertMetadata(client(), { id: "show-2", stableKey: "show-2", title: "Other Show", type: "tv_show", releaseDate: "2026-01-01" });
	await client().insert(schema.metadataGenres).values({ metadataId: "show-2", genreId: "genre-drama" });

	const response = await app.handle(titleRequest("include=collection,seasons,mediaFiles,similar,externalIds"));

	expect(response.status).toBe(200);
	const body = (await response.json()) as {
		collection?: { id: string; name: string } | null;
		seasons?: { data: Array<{ id: string }>; hasMore: boolean };
		mediaFiles?: { data: Array<{ id: string }>; hasMore: boolean };
		similar?: { data: Array<{ id: string }>; hasMore: boolean };
		externalIds?: Array<{ name: string; externalId: string }>;
	};
	expect({ id: body.collection?.id, name: body.collection?.name }).toEqual({ id: "collection-saga", name: "Saga" });
	expect(body.seasons?.data.map((season) => season.id)).toEqual(["season-1"]);
	expect(body.seasons?.hasMore).toBe(false);
	expect(body.mediaFiles?.data.map((file) => file.id).toSorted()).toEqual(["mf-1", "mf-2", "mf-3", "mf-4", "mf-5", "mf-6"]);
	expect(body.mediaFiles?.hasMore).toBe(false);
	expect(body.similar?.data.map((row) => row.id)).toEqual(["show-2"]);
	expect(body.similar?.hasMore).toBe(false);
	expect(body.externalIds?.map((provider) => provider.externalId)).toEqual(["42"]);
	expect(body.externalIds?.map((provider) => provider.name)).toEqual(["tmdb"]);
	expect(body).not.toHaveProperty("collections");
	expect(body).not.toHaveProperty("providers");
	expect(body).not.toHaveProperty("genres");
});

test("metadata include=mediaFiles exposes only the public library fields to a non-administrator", async () => {
	signIn();
	await seedTitleRelations();

	const response = await app.handle(titleRequest("include=mediaFiles"));

	expect(response.status).toBe(200);
	const body = (await response.json()) as {
		mediaFiles?: { data: Array<{ library?: Record<string, unknown> }> };
	};
	expect(body.mediaFiles?.data[0]?.library).toEqual({
		id: "lib-tv",
		name: "TV",
		type: "tv_shows",
		createdAt: expect.any(String),
		updatedAt: expect.any(String),
	});
});

/** A title with the given season and media file counts; files are oldest-first by id number. */
async function seedCountedShow(id: string, seasonCount: number, fileCount: number): Promise<void> {
	const pad = (n: number) => String(n).padStart(2, "0");
	await insertMetadata(client(), { id, stableKey: id, title: `Show ${id}`, type: "tv_show", releaseDate: "2026-01-01" });
	await insertSeasons(
		client(),
		Array.from({ length: seasonCount }, (_, index) => ({
			id: `season-${id}-${pad(index + 1)}`,
			stableKey: `season-${id}-${pad(index + 1)}`,
			metadataId: id,
			seasonNumber: index + 1,
		})),
	);
	await insertEpisodes(
		client(),
		Array.from({ length: fileCount }, (_, index) => ({
			id: `ep-${id}-${pad(index + 1)}`,
			stableKey: `ep-${id}-${pad(index + 1)}`,
			seasonId: `season-${id}-01`,
			episodeNumber: index + 1,
			title: `Episode ${index + 1}`,
		})),
	);
	const base = Date.UTC(2026, 0, 1);
	await insertMediaFiles(
		client(),
		Array.from({ length: fileCount }, (_, index) => ({
			id: `mf-${id}-${pad(index + 1)}`,
			libraryId: "lib-tv",
			metadataId: id,
			episodeId: `ep-${id}-${pad(index + 1)}`,
			filePath: `/tv/${id}-e${index + 1}.mkv`,
			fileName: `e${index + 1}.mkv`,
			createdAt: new Date(base + index * 60_000),
			updatedAt: new Date(base + index * 60_000),
		})),
	);
}

function countedShowRequest(id: string): Request {
	return new Request(`http://localhost/metadata/${id}?include=seasons,mediaFiles`, {
		headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
	});
}

interface CountedShowBody {
	seasons?: { data: Array<{ id: string }>; hasMore: boolean };
	mediaFiles?: { data: Array<{ id: string }>; hasMore: boolean };
}

async function readCountedShow(id: string): Promise<{ status: number; body: CountedShowBody }> {
	const response = await app.handle(countedShowRequest(id));

	return { status: response.status, body: (await response.json()) as CountedShowBody };
}

test("a single title reports no further page for exactly one page of seasons and media files", async () => {
	signIn();
	await seedCountedShow("show-page", 20, 20);

	const { status, body } = await readCountedShow("show-page");

	expect(status).toBe(200);
	expect(body.seasons?.data).toHaveLength(20);
	expect(body.seasons?.data[0]?.id).toBe("season-show-page-01");
	expect(body.seasons?.data[19]?.id).toBe("season-show-page-20");
	expect(body.seasons?.hasMore).toBe(false);
	expect(body.mediaFiles?.data).toHaveLength(20);
	expect(body.mediaFiles?.data[0]?.id).toBe("mf-show-page-20");
	expect(body.mediaFiles?.data[19]?.id).toBe("mf-show-page-01");
	expect(body.mediaFiles?.hasMore).toBe(false);
});

test("a single title reports a further page when one season and media file pass the first page", async () => {
	signIn();
	await seedCountedShow("show-over", 21, 21);

	const { status, body } = await readCountedShow("show-over");

	expect(status).toBe(200);
	expect(body.seasons?.data).toHaveLength(20);
	expect(body.seasons?.data[0]?.id).toBe("season-show-over-01");
	expect(body.seasons?.data[19]?.id).toBe("season-show-over-20");
	expect(body.seasons?.hasMore).toBe(true);
	expect(body.mediaFiles?.data).toHaveLength(20);
	expect(body.mediaFiles?.data[0]?.id).toBe("mf-show-over-21");
	expect(body.mediaFiles?.data[19]?.id).toBe("mf-show-over-02");
	expect(body.mediaFiles?.hasMore).toBe(true);
});

test("a single title projects its core with fields and still carries the requested group", async () => {
	signIn();
	await seedTitleRelations();

	const response = await app.handle(titleRequest("fields=id,title&include=genres"));

	expect(response.status).toBe(200);
	const body = (await response.json()) as { id: string; title: string; genres?: Array<{ name: string }> };
	expect({ id: body.id, title: body.title }).toEqual({ id: "show-1", title: "Show" });
	expect(Object.keys(body).toSorted()).toEqual(["genres", "id", "latestMediaCreatedAt", "newContent", "title"]);
	expect(body.genres?.map((genre) => genre.name)).toEqual(["Drama"]);
});

/** A movie title with the given enabled flags, for the include=actions matrix below. */
async function seedMovieTitleActions(id: string, enabled: boolean[], contentRating?: string): Promise<void> {
	await insertMetadata(client(), {
		id,
		stableKey: id,
		title: id,
		type: "movie",
		releaseDate: "2020-01-01",
		...(contentRating === undefined ? {} : { contentRating }),
	});
	await insertMovies(client(), { id: `movie-${id}`, stableKey: id, metadataId: id });
	if (enabled.length === 0) return;
	await insertMediaFiles(
		client(),
		enabled.map((isEnabled, index) => ({
			id: `${id}-mf-${index}`,
			libraryId: "lib-tv",
			metadataId: id,
			movieId: `movie-${id}`,
			filePath: `/movies/${id}-${index}.mkv`,
			fileName: `${id}-${index}.mkv`,
			isEnabled,
		})),
	);
}

function movieTitleRequest(id: string, profileId = "profile-1"): Request {
	return new Request(`http://localhost/metadata/${id}?fields=id&include=actions`, {
		headers: { authorization: "Bearer test", "x-profile-id": profileId },
	});
}

const MANAGEMENT_DENIED = {
	edit: { allowed: false, code: "permission.denied" },
	delete: { allowed: false, code: "permission.denied" },
	refresh: { allowed: false, code: "permission.denied" },
	identify: { allowed: false, code: "permission.denied" },
	manage: { allowed: false, code: "permission.denied" },
};
const PROFILE_REQUIRED_ACTIONS = {
	play: { allowed: false, code: "play.profile_required" },
	download: { allowed: false, code: "download.profile_required" },
	...MANAGEMENT_DENIED,
};

const READ_ONLY_ADMIN_KEY = {
	id: "key-readonly",
	scope: "read_only",
	expiresAt: null,
	user: { id: "admin-1", name: "Admin", email: "admin@example.com", role: "admin", banned: false, banExpires: null },
} as const;

function stubReadOnlyAdminKey(): void {
	stubs.push(stubMethod(apiKeysService, "authenticate", async () => READ_ONLY_ADMIN_KEY));
}

test("a title's actions refuse catalog management for an administrator using a read-only API key", async () => {
	stubReadOnlyAdminKey();
	await insertUsers(client(), { id: "admin-1", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" });
	await insertProfiles(client(), { id: "admin-profile", userId: "admin-1", name: "Admin" });
	await seedMovieTitleActions("movie-readonly", [true]);

	const response = await app.handle(
		new Request("http://localhost/metadata/movie-readonly?fields=id&include=actions", {
			headers: { "x-api-key": "rv_readonly", "x-profile-id": "admin-profile" },
		}),
	);

	expect(response.status).toBe(200);
	const body = (await response.json()) as { actions?: unknown };
	expect(body.actions).toEqual({
		play: { allowed: true },
		download: { allowed: true },
		...MANAGEMENT_DENIED,
	});
});

test("a single title without media files refuses playback and download in its actions", async () => {
	signIn();
	await seedMovieTitleActions("movie-none", []);

	const response = await app.handle(movieTitleRequest("movie-none"));

	expect(response.status).toBe(200);
	const body = (await response.json()) as { id: string; actions?: unknown };
	expect(body.id).toBe("movie-none");
	expect(body.actions).toEqual({
		play: { allowed: false, code: "play.no_files" },
		download: { allowed: false, code: "download.no_files" },
		...MANAGEMENT_DENIED,
	});
});

test("a single title with one disabled file reports its actions as unavailable", async () => {
	signIn();
	await seedMovieTitleActions("movie-one-disabled", [false]);

	const response = await app.handle(movieTitleRequest("movie-one-disabled"));

	expect(response.status).toBe(200);
	const body = (await response.json()) as { id: string; actions?: unknown };
	expect(body.id).toBe("movie-one-disabled");
	expect(body.actions).toEqual({
		play: { allowed: false, code: "play.unavailable" },
		download: { allowed: false, code: "download.unavailable" },
		...MANAGEMENT_DENIED,
	});
});

test("a single title with many files and one enabled allows playback and download in its actions", async () => {
	signIn();
	await seedMovieTitleActions(
		"movie-mixed",
		Array.from({ length: 12 }, (_, index) => index === 11),
	);

	const response = await app.handle(movieTitleRequest("movie-mixed"));

	expect(response.status).toBe(200);
	const body = (await response.json()) as { id: string; actions?: unknown };
	expect(body.id).toBe("movie-mixed");
	expect(body.actions).toEqual({
		play: { allowed: true },
		download: { allowed: true },
		...MANAGEMENT_DENIED,
	});
});

test("a single title with every file disabled reports its actions as unavailable", async () => {
	signIn();
	await seedMovieTitleActions("movie-all-disabled", [false, false, false, false]);

	const response = await app.handle(movieTitleRequest("movie-all-disabled"));

	expect(response.status).toBe(200);
	const body = (await response.json()) as { id: string; actions?: unknown };
	expect(body.id).toBe("movie-all-disabled");
	expect(body.actions).toEqual({
		play: { allowed: false, code: "play.unavailable" },
		download: { allowed: false, code: "download.unavailable" },
		...MANAGEMENT_DENIED,
	});
});

test("the metadata list reports each title's actions from its own files when actions is requested", async () => {
	signIn();
	await seedMovieTitleActions("list-none", []);
	await seedMovieTitleActions("list-one-disabled", [false]);
	await seedMovieTitleActions("list-mixed", [true, false]);

	const response = await app.handle(listRequest("metadataIds=list-none,list-one-disabled,list-mixed&include=actions&fields=id"));

	expect(response.status).toBe(200);
	const body = (await response.json()) as { data: Array<{ id: string; actions?: unknown }> };
	const actionsById = Object.fromEntries(body.data.map((row) => [row.id, row.actions]));
	expect(actionsById).toEqual({
		"list-none": {
			play: { allowed: false, code: "play.no_files" },
			download: { allowed: false, code: "download.no_files" },
			...MANAGEMENT_DENIED,
		},
		"list-one-disabled": {
			play: { allowed: false, code: "play.unavailable" },
			download: { allowed: false, code: "download.unavailable" },
			...MANAGEMENT_DENIED,
		},
		"list-mixed": {
			play: { allowed: true },
			download: { allowed: true },
			...MANAGEMENT_DENIED,
		},
	});
});

test("a single title refuses playback and download in its actions until a profile is selected", async () => {
	signIn();

	const response = await app.handle(
		new Request("http://localhost/metadata/show-1?fields=id&include=actions", {
			headers: { authorization: "Bearer test" },
		}),
	);

	expect(response.status).toBe(200);
	const body = (await response.json()) as { id: string; actions?: unknown };
	expect(body.actions).toEqual(PROFILE_REQUIRED_ACTIONS);
});

test("a single title refuses playback and download in its actions for an unknown profile", async () => {
	signIn();

	const response = await app.handle(movieTitleRequest("show-1", "profile-missing"));

	expect(response.status).toBe(200);
	const body = (await response.json()) as { id: string; actions?: unknown };
	expect(body.actions).toEqual(PROFILE_REQUIRED_ACTIONS);
});

test("a single title above the profile ceiling stays not found with include=actions", async () => {
	signIn();
	await insertProfilePolicies(client(), {
		id: "policy-kids",
		name: "Kids",
		rules: { "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"], "content.includeUnrated": false },
	});
	await insertProfiles(client(), { id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });
	await seedMovieTitleActions("movie-rated-r", [true], "R");

	const refused = await app.handle(movieTitleRequest("movie-rated-r", "profile-kids"));
	expect(refused.status).toBe(404);
	expect(((await refused.json()) as { code: string }).code).toBe("entity.not_found");

	const allowed = await app.handle(movieTitleRequest("movie-rated-r"));
	expect(allowed.status).toBe(200);
	const body = (await allowed.json()) as { id: string; actions?: unknown };
	expect(body.id).toBe("movie-rated-r");
	expect(body.actions).toEqual({
		play: { allowed: true },
		download: { allowed: true },
		...MANAGEMENT_DENIED,
	});
});

test("a single title refuses an unknown include name", async () => {
	signIn();

	const response = await app.handle(titleRequest("include=secrets"));

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_include" });
});

test("the metadata list accepts the indexed runtime and castOrder sorts", async () => {
	signIn();

	for (const sortBy of ["runtime", "castOrder"]) {
		const response = await app.handle(
			new Request(`http://localhost/metadata?sortBy=${sortBy}`, {
				headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
			}),
		);

		expect(response.status).toBe(200);
	}
});

test("up-next answers with a data envelope of effective-order episodes", async () => {
	signIn();

	const response = await app.handle(upNextRequest("show-1"));

	expect(response.status).toBe(200);
	const body = (await response.json()) as { data: Array<{ episodeId: string; mediaFileId: string; reason: string }> };
	expect(body.data.map((entry) => entry.episodeId)).toEqual(["e-1", "e-2", "e-3", "e-4", "e-5"]);
	expect(body.data[0]?.mediaFileId).toBe("mf-1");
	expect(body.data[0]?.reason).toBe("unwatched");
});

test("up-next refuses a limit outside the 3–5 window and accepts its bounds", async () => {
	signIn();

	const small = await app.handle(upNextRequest("show-1", "?limit=1"));
	const large = await app.handle(upNextRequest("show-1", "?limit=99"));
	const atMinimum = await app.handle(upNextRequest("show-1", "?limit=3"));
	const atMaximum = await app.handle(upNextRequest("show-1", "?limit=5"));

	expect(small.status).toBe(400);
	expect(((await small.json()) as { code: string }).code).toBe("validation.invalid_request");
	expect(large.status).toBe(400);
	expect(((await large.json()) as { code: string }).code).toBe("validation.invalid_request");
	expect(((await atMinimum.json()) as { data: unknown[] }).data).toHaveLength(3);
	expect(((await atMaximum.json()) as { data: unknown[] }).data).toHaveLength(5);
});

test("up-next reports a missing title with the entity not-found code", async () => {
	signIn();

	const response = await app.handle(upNextRequest("show-missing"));

	expect(response.status).toBe(404);
	expect((await response.json()) as { code: string }).toMatchObject({ code: "entity.not_found" });
});

test("up-next is limited to 30 requests per minute", async () => {
	signIn();
	for (let index = 0; index < 30; index++) await app.handle(upNextRequest("show-1"));

	const response = await app.handle(upNextRequest("show-1"));

	expect(response.status).toBe(429);
	expect((await response.json()) as { code: string }).toMatchObject({ code: "rate_limit.exceeded" });
});

function neighborsRequest(episodeId: string, profileId = "profile-1"): Request {
	return new Request(`http://localhost/episodes/${episodeId}/neighbors`, {
		headers: { authorization: "Bearer test", "x-profile-id": profileId },
	});
}

test("neighbors answers with the previous and next episode of the requested one", async () => {
	signIn();

	const response = await app.handle(neighborsRequest("e-3"));

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		metadataId: "show-1",
		episodeId: "e-3",
		previous: { episodeId: "e-2", mediaFileId: "mf-2" },
		next: { episodeId: "e-4", mediaFileId: "mf-4" },
	});
});

test("neighbors refuses an unknown episode", async () => {
	signIn();

	const response = await app.handle(neighborsRequest("e-foreign"));

	expect(response.status).toBe(404);
	expect((await response.json()) as { code: string }).toMatchObject({ code: "entity.not_found" });
});

test("neighbors is limited to 30 requests per minute", async () => {
	signIn();
	for (let index = 0; index < 30; index++) await app.handle(neighborsRequest("e-2"));

	const response = await app.handle(neighborsRequest("e-2"));

	expect(response.status).toBe(429);
	expect((await response.json()) as { code: string }).toMatchObject({ code: "rate_limit.exceeded" });
});

function progressRequest(metadataId: string, profileId = "profile-1"): Request {
	return new Request(`http://localhost/me/series/${metadataId}/progress`, {
		headers: { authorization: "Bearer test", "x-profile-id": profileId },
	});
}

test("progress answers with watched and total counts and the next episode", async () => {
	signIn();

	const response = await app.handle(progressRequest("show-1"));

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		metadataId: "show-1",
		watched: 0,
		total: 6,
		percent: 0,
		nextEpisode: { episodeId: "e-1", mediaFileId: "mf-1" },
		lastWatchedEpisode: null,
	});
});

test("progress refuses an unknown title with the entity not-found code", async () => {
	signIn();

	const response = await app.handle(progressRequest("show-missing"));

	expect(response.status).toBe(404);
	expect((await response.json()) as { code: string }).toMatchObject({ code: "entity.not_found" });
});

test("progress is limited to 30 requests per minute", async () => {
	signIn();
	for (let index = 0; index < 30; index++) await app.handle(progressRequest("show-1"));

	const response = await app.handle(progressRequest("show-1"));

	expect(response.status).toBe(429);
	expect((await response.json()) as { code: string }).toMatchObject({ code: "rate_limit.exceeded" });
});

test("up-next refuses a series above the profile ceiling exactly like a missing series", async () => {
	signIn();
	await insertKidsProfile();
	await insertRatedShow("show-r", "R");

	const hidden = await app.handle(upNextRequest("show-r", "", "profile-kids"));
	const missing = await app.handle(upNextRequest("show-missing", "", "profile-kids"));

	expect(hidden.status).toBe(404);
	expect(missing.status).toBe(404);
	expect(await hidden.json()).toMatchObject(HIDDEN_SHOW_ERROR);
	expect(await missing.json()).toMatchObject(MISSING_SHOW_ERROR);
});

test("series progress refuses a series above the profile ceiling exactly like a missing series", async () => {
	signIn();
	await insertKidsProfile();
	await insertRatedShow("show-r", "R");

	const hidden = await app.handle(progressRequest("show-r", "profile-kids"));
	const missing = await app.handle(progressRequest("show-missing", "profile-kids"));

	expect([hidden.status, missing.status]).toEqual([404, 404]);
	expect(await hidden.json()).toMatchObject(HIDDEN_SHOW_ERROR);
	expect(await missing.json()).toMatchObject(MISSING_SHOW_ERROR);
});

test("neighbors refuses an episode of a series above the profile ceiling exactly like a missing episode", async () => {
	signIn();
	await insertKidsProfile();
	await insertRatedShow("show-r", "R");

	const hidden = await app.handle(neighborsRequest("e-show-r", "profile-kids"));
	const missing = await app.handle(neighborsRequest("e-missing", "profile-kids"));

	expect(hidden.status).toBe(404);
	expect(missing.status).toBe(404);
	expect(await hidden.json()).toMatchObject({
		code: "entity.not_found",
		params: { entityType: "Episode", entityId: "e-show-r" },
	});
	expect(await missing.json()).toMatchObject({
		code: "entity.not_found",
		params: { entityType: "Episode", entityId: "e-missing" },
	});
});

test("a restricted profile reads up-next, progress and neighbors of a series inside its ceiling", async () => {
	signIn();
	await insertKidsProfile();
	await insertRatedShow("show-g", "G");
	await insertRatedShow("show-r", "R");

	const upNext = await app.handle(upNextRequest("show-g", "", "profile-kids"));
	const progress = await app.handle(progressRequest("show-g", "profile-kids"));
	const neighbors = await app.handle(neighborsRequest("e-show-g", "profile-kids"));
	const adult = await app.handle(upNextRequest("show-r", "", "profile-1"));

	expect(upNext.status).toBe(200);
	expect(await upNext.json()).toMatchObject({ data: [{ episodeId: "e-show-g", mediaFileId: "mf-show-g" }] });
	expect(progress.status).toBe(200);
	expect(await progress.json()).toMatchObject({ metadataId: "show-g", total: 1 });
	expect(neighbors.status).toBe(200);
	expect(await neighbors.json()).toMatchObject({ metadataId: "show-g", episodeId: "e-show-g", previous: null, next: null });
	expect(adult.status).toBe(200);
	expect(await adult.json()).toMatchObject({ data: [{ episodeId: "e-show-r" }] });
});

test("list route narrows titles by SDK resolution and stream-language filters", async () => {
	signIn();
	await insertLibraries(client(), { id: "lib-movies", name: "Movies", type: "movies" });
	await insertMetadata(client(), [
		{
			id: "m-match",
			stableKey: "m-match",
			title: "Match",
			type: "movie",
			releaseDate: "2020-01-01",
			latestMediaCreatedAt: new Date(1_000_000),
		},
		{
			id: "m-other",
			stableKey: "m-other",
			title: "Other",
			type: "movie",
			releaseDate: "2021-01-01",
			latestMediaCreatedAt: new Date(2_000_000),
		},
	]);
	await insertMovies(client(), [
		{ id: "movie-match", stableKey: "m-match", metadataId: "m-match" },
		{ id: "movie-other", stableKey: "m-other", metadataId: "m-other" },
	]);
	await insertMediaFiles(client(), [
		{
			id: "mf-match",
			libraryId: "lib-movies",
			metadataId: "m-match",
			movieId: "movie-match",
			fileName: "match.mkv",
			filePath: "/match.mkv",
		},
		{
			id: "mf-other",
			libraryId: "lib-movies",
			metadataId: "m-other",
			movieId: "movie-other",
			fileName: "other.mkv",
			filePath: "/other.mkv",
		},
	]);
	await client()
		.insert(schema.mediaFileVideoStreams)
		.values([
			{ mediaFileId: "mf-match", index: 0, codecName: "h264", width: 1920, height: 1080 },
			{ mediaFileId: "mf-other", index: 0, codecName: "h264", width: 1280, height: 720 },
		]);
	await client()
		.insert(schema.mediaFileAudioStreams)
		.values([
			{ mediaFileId: "mf-match", index: 0, codecName: "aac", channels: 2, language: "EN" },
			{ mediaFileId: "mf-other", index: 0, codecName: "aac", channels: 2, language: "de" },
		]);
	await client()
		.insert(schema.subtitles)
		.values([
			{ mediaFileId: "mf-match", language: "PL", format: "srt", type: "external", filePath: "/match.pl.srt" },
			{ mediaFileId: "mf-other", language: "en", format: "srt", type: "external", filePath: "/other.en.srt" },
		]);

	const response = await app.handle(
		new Request("http://localhost/metadata?resolution=1080p&audioLanguage=EN&subtitleLanguage=pl", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(200);
	const body = (await response.json()) as { data: Array<{ id: string }> };
	expect(body.data.map((row) => row.id)).toEqual(["m-match"]);
});

test("similar answers 404 for an unknown title", async () => {
	signIn();

	const response = await app.handle(
		new Request("http://localhost/metadata/00000000-0000-4000-8000-000000000000/similar", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(404);
	expect((await response.json()).code).toBe("entity.not_found");
});

/**
 * `metadataRoutes` is mounted at `/v1/metadata` by the app; this harness mounts
 * the plugin directly, so the path is `/metadata`. Every statement is prepared
 * through the test database's `query`, so an untouched spy after the accepted
 * request proves the rejected one built no SQL — not even a count or group read.
 */
test("GET /v1/metadata accepts the exact offset ceiling and refuses one row past it without querying", async () => {
	signIn();
	const request = (search: string): Promise<Response> =>
		app.handle(
			new Request(`http://localhost/metadata?${search}`, {
				headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
			}),
		);

	const query = spyOn(sqlite(), "query");
	try {
		const accepted = await request("page=21&limit=500"); // (21 - 1) * 500 = 10,000
		expect(accepted.status).toBe(200);
		expect((await accepted.json()) as { page: number }).toMatchObject({ page: 21, limit: 500 });
		expect(query).toHaveBeenCalled();
		query.mockClear();

		const rejected = await request("page=10002&limit=1"); // (10002 - 1) * 1 = 10,001
		expect(rejected.status).toBe(400);
		expect((await rejected.json()) as { code: string }).toMatchObject({
			code: "validation.pagination_offset_exceeded",
			params: { offset: 10_001, maxOffset: 10_000 },
		});
		expect(query).not.toHaveBeenCalled();
	} finally {
		query.mockRestore();
	}
});

function refreshRequest(scope: string): Request {
	return new Request("http://localhost/metadata/show-1/refresh", {
		method: "POST",
		headers: { authorization: "Bearer test", "x-profile-id": "profile-1", "content-type": "application/json" },
		body: JSON.stringify({ scope }),
	});
}

test("a full title refresh queues one operation and answers 202 with its id", async () => {
	signIn("user-1", "admin");
	workerService.registry.register(metadataRefreshWorker);
	try {
		const response = await app.handle(refreshRequest("all"));
		const operations = await client().select({ id: schema.workerOperations.id }).from(schema.workerOperations);
		const jobs = await client().select({ data: schema.workerJobs.data }).from(schema.workerJobs);

		expect(response.status).toBe(202);
		expect(await response.json()).toEqual({ success: true, operationId: operations[0]?.id, status: "pending" });
		expect(jobs.map((job) => JSON.parse(job.data) as unknown)).toEqual([{ metadataId: "show-1", scope: "all" }]);
	} finally {
		workerService.registry.unregister(metadataRefreshWorker.id);
	}
});

test("an artwork-only title refresh queues one operation and answers 202 with its id", async () => {
	signIn("user-1", "admin");
	workerService.registry.register(metadataRefreshWorker);
	try {
		const response = await app.handle(refreshRequest("images"));
		const operations = await client().select({ id: schema.workerOperations.id }).from(schema.workerOperations);
		const jobs = await client().select({ data: schema.workerJobs.data }).from(schema.workerJobs);

		expect(response.status).toBe(202);
		expect(await response.json()).toEqual({ success: true, operationId: operations[0]?.id, status: "pending" });
		expect(jobs.map((job) => JSON.parse(job.data) as unknown)).toEqual([{ metadataId: "show-1", scope: "images" }]);
	} finally {
		workerService.registry.unregister(metadataRefreshWorker.id);
	}
});

test("a title refresh refuses an unknown scope", async () => {
	signIn("user-1", "admin");

	const response = await app.handle(refreshRequest("everything"));

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_request" });
});

test("a split dry run previews from the top-level metadata route", async () => {
	signIn("user-1", "admin");
	// Two libraries, one movie file each: the split has two groups to report.
	await insertMetadata(client(), { id: "movie-1", stableKey: "movie-1", title: "Movie", type: "movie", releaseDate: "2020-01-01" });
	await insertMovies(client(), { id: "movie-row-1", stableKey: "movie-1", metadataId: "movie-1" });
	await insertLibraries(client(), { id: "lib-movies", name: "Movies", type: "movies" });
	await insertMediaFiles(client(), [
		{ id: "mf-a", libraryId: "lib-tv", metadataId: "movie-1", movieId: "movie-row-1", filePath: "/tv/a.mkv", fileName: "a.mkv" },
		{ id: "mf-b", libraryId: "lib-movies", metadataId: "movie-1", movieId: "movie-row-1", filePath: "/movies/b.mkv", fileName: "b.mkv" },
	]);

	const response = await app.handle(
		new Request("http://localhost/metadata/movie-1/split", {
			method: "POST",
			headers: { authorization: "Bearer test", "content-type": "application/json" },
			body: JSON.stringify({ mode: "library", dryRun: true }),
		}),
	);

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ dryRun: true, metadataId: "movie-1", mode: "library", counts: { groupsFound: 2 } });
});

test("a non-admin is refused a metadata split", async () => {
	signIn();

	const response = await app.handle(
		new Request("http://localhost/metadata/show-1/split", {
			method: "POST",
			headers: { authorization: "Bearer test", "content-type": "application/json" },
			body: JSON.stringify({ mode: "library", dryRun: true }),
		}),
	);

	expect(response.status).toBe(403);
});

test("a merge dry run previews from the top-level metadata route", async () => {
	signIn("user-1", "admin");
	await insertMetadata(client(), [
		{ id: "dup-1", stableKey: "dup-1", title: "Film", type: "movie", releaseDate: "2020-01-01" },
		{ id: "dup-2", stableKey: "dup-2", title: "Film (duplicate)", type: "movie", releaseDate: "2020-01-01" },
	]);
	await insertMovies(client(), { id: "dup-movie-row", stableKey: "dup-2", metadataId: "dup-2" });
	await insertMediaFiles(client(), {
		id: "mf-dup",
		libraryId: "lib-tv",
		metadataId: "dup-2",
		movieId: "dup-movie-row",
		filePath: "/tv/dup.mkv",
		fileName: "dup.mkv",
	});

	const response = await app.handle(
		new Request("http://localhost/metadata/dup-1/merge", {
			method: "POST",
			headers: { authorization: "Bearer test", "content-type": "application/json" },
			body: JSON.stringify({ sourceIds: ["dup-2"], dryRun: true }),
		}),
	);

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ dryRun: true, targetId: "dup-1", sourceIds: ["dup-2"] });
});

test("provider linking moved to /metadata/:id/provider-links", async () => {
	// An explicit viewer session keeps this independent of the stubs earlier tests leave installed.
	signIn();
	const headers = { authorization: "Bearer test", "content-type": "application/json" };
	const body = JSON.stringify({ providerId: "tmdb", externalId: "1" });
	const renamed = await app.handle(new Request("http://localhost/metadata/show-1/provider-links", { method: "POST", headers, body }));
	const old = await app.handle(new Request("http://localhost/metadata/show-1/providers", { method: "POST", headers, body }));

	// Registered but admin-only answers 403; the retired path is not routed at all.
	expect([renamed.status, old.status]).toEqual([403, 404]);
});

test("a single title carries crew, rating and collections when they are requested", async () => {
	signIn();
	await insertCollections(client(), { id: "collection-1", stableKey: "collection-1", name: "Shelf" });
	await client().insert(schema.metadataCollections).values({ metadataId: "show-1", collectionId: "collection-1", sortOrder: 0 });

	const response = await app.handle(titleRequest("fields=id&include=crew,rating,collections"));
	const body = (await response.json()) as {
		id: string;
		crew?: unknown[];
		rating?: { avgScore: number; scores: unknown[] };
		collections?: Array<{ id: string }>;
	};

	expect(response.status).toBe(200);
	expect(body.id).toBe("show-1");
	expect(body.crew).toEqual([]);
	expect(body.rating).toEqual({ avgScore: 0, scores: [] });
	expect(body.collections?.map((row) => row.id)).toEqual(["collection-1"]);
});

test("a single title leaves crew, rating and collections out unless they are asked for", async () => {
	signIn();

	const response = await app.handle(titleRequest("fields=id"));
	const body = (await response.json()) as Record<string, unknown>;

	expect(response.status).toBe(200);
	expect(body).not.toHaveProperty("crew");
	expect(body).not.toHaveProperty("rating");
	expect(body).not.toHaveProperty("collections");
});

test("a single title accepts every include name the contract declares", async () => {
	signIn();
	await seedTitleRelations();
	await insertMetadata(client(), { id: "show-2", stableKey: "show-2", title: "Other Show", type: "tv_show", releaseDate: "2026-01-01" });
	await client().insert(schema.metadataGenres).values({ metadataId: "show-2", genreId: "genre-drama" });

	const response = await app.handle(
		titleRequest(
			"include=state,actions,images,genres,companies,keywords,cast,crew,collection,collections,rating,seasons,mediaFiles,similar,externalIds,configuration",
		),
	);
	const body = (await response.json()) as {
		id: string;
		state?: { status: string };
		actions?: { play: { allowed: boolean } };
		images?: Array<{ imageType: string }>;
		genres?: Array<{ name: string }>;
		companies?: Array<{ name: string }>;
		keywords?: Array<{ name: string }>;
		cast?: Array<{ role: string }>;
		crew?: unknown[];
		collection?: { id: string } | null;
		collections?: Array<{ id: string }>;
		rating?: { avgScore: number };
		seasons?: { data: Array<{ id: string }> };
		mediaFiles?: { data: Array<{ id: string }> };
		similar?: { data: Array<{ id: string }> };
		externalIds?: Array<{ externalId: string }>;
	};

	expect(response.status).toBe(200);
	expect(body.id).toBe("show-1");
	expect(body.state?.status).toBe("unwatched");
	expect(body.actions?.play).toEqual({ allowed: true });
	expect(body.images?.map((image) => image.imageType)).toEqual(["poster"]);
	expect(body.genres?.map((genre) => genre.name)).toEqual(["Drama"]);
	expect(body.companies?.map((company) => company.name)).toEqual(["Studio"]);
	expect(body.keywords?.map((keyword) => keyword.name)).toEqual(["reunion"]);
	expect(body.cast?.map((credit) => credit.role)).toEqual(["Lead"]);
	expect(body.crew).toEqual([]);
	expect(body.collection?.id).toBe("collection-saga");
	expect(body.collections?.map((collection) => collection.id)).toEqual(["collection-saga"]);
	expect(body.rating?.avgScore).toBe(0);
	expect(body.seasons?.data.map((season) => season.id)).toEqual(["season-1"]);
	expect(body.mediaFiles?.data).toHaveLength(6);
	expect(body.similar?.data.map((row) => row.id)).toEqual(["show-2"]);
	expect(body.externalIds?.map((provider) => provider.externalId)).toEqual(["42"]);
});

test("a single title refuses a seventeenth include name", async () => {
	signIn();

	const response = await app.handle(
		titleRequest(
			"include=state,actions,images,genres,companies,keywords,cast,crew,collection,collections,rating,seasons,mediaFiles,similar,externalIds,configuration,secrets",
		),
	);

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_request" });
});

test("the metadata list carries the rating when include=rating asks for it", async () => {
	signIn();

	const response = await app.handle(listRequest("metadataIds=show-1&include=rating"));
	const body = (await response.json()) as { data: Array<{ id: string; rating?: { avgScore: number; scores: unknown[] } }> };

	expect(response.status).toBe(200);
	expect(body.data[0]?.rating).toEqual({ avgScore: 0, scores: [] });
});
