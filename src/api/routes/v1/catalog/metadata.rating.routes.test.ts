// awaits: sequential-file — the profiles, titles and provider rows are written before each request
import { afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { providerService } from "@/plugins/capabilities/provider.service";
import { clearSimilarIdsCache } from "@/repositories/catalog/metadata/metadata-recommendations.reader";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { clearPolicyState, insertPolicyProfiles, setContentRating } from "../../../../../tests/helpers/kids-policy.fixture";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { insertGenres, insertMetadataProviders, insertProviders } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { metadataRoutes } from "./metadata.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(metadataRoutes);
const { client } = useTestDatabase();
const stubs: MethodStub[] = [];

function get(path: string, profileId: string): Promise<Response> {
	return app.handle(new Request(`http://localhost${path}`, { headers: { authorization: "Bearer test", "x-profile-id": profileId } }));
}

function offerLogo(): void {
	stubs.push(
		stubMethod(providerService, "fetchImagesByProvider", () => Promise.resolve([{ type: "logo", url: "https://image.example/logo.png" }])),
	);
}

beforeEach(async () => {
	clearRateLimitBuckets();
	invalidateResponseBodies();
	clearSimilarIdsCache();
	await insertPolicyProfiles(client());
	await setContentRating(client(), "movie-g-source", "G");
	await setContentRating(client(), "movie-g", "G");
	await setContentRating(client(), "movie-r", "R");
	await setContentRating(client(), "movie-r-source", "R");
	await insertGenres(client(), { id: "g-action", stableKey: "g-action", name: "Action" });
	await client()
		.insert(schema.metadataGenres)
		.values([
			{ metadataId: "movie-g-source", genreId: "g-action" },
			{ metadataId: "movie-g", genreId: "g-action" },
			{ metadataId: "movie-r", genreId: "g-action" },
			{ metadataId: "movie-r-source", genreId: "g-action" },
		]);
	const [provider] = await insertProviders(client(), { stableKey: "tmdb-1", name: "tmdb", entityType: "movie", externalId: "1" });
	if (!provider) throw new Error("Expected the provider insert to return a row");
	await insertMetadataProviders(client(), { metadataId: "movie-r", providerId: provider.id });
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	clearPolicyState();
	clearSimilarIdsCache();
	invalidateResponseBodies();
	clearRateLimitBuckets();
});

test("a restricted profile's similar list leaves out titles above its ceiling and counts only the rest", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await get("/metadata/movie-g-source/similar", "profile-kids");
	const body = (await response.json()) as { data: Array<{ id: string }>; total: number };

	expect(response.status).toBe(200);
	expect(body.data.map((title) => title.id)).toEqual(["movie-g"]);
	expect(body.total).toBe(1);
});

test("a restricted profile reads the detail with its allowed similar section", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await get("/metadata/movie-g-source?include=similar&fields=id,title", "profile-kids");
	const body = (await response.json()) as { id: string; similar?: { data: Array<{ id: string }> } };

	expect(response.status).toBe(200);
	expect(body.id).toBe("movie-g-source");
	expect(body.similar?.data.map((title) => title.id)).toEqual(["movie-g"]);
});

test("a restricted profile gets a not-found answer for the similar list of a title above its ceiling", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await get("/metadata/movie-r-source/similar", "profile-kids");

	expect(response.status).toBe(404);
	expect(((await response.json()) as { code: string }).code).toBe("entity.not_found");
});

test("an unrestricted profile's similar list includes the titles above a restricted ceiling and counts them all", async () => {
	stubs.push(stubSignedInSession("user-2"));

	const response = await get("/metadata/movie-g-source/similar", "profile-adult");
	const body = (await response.json()) as { data: Array<{ id: string }>; total: number };

	expect(response.status).toBe(200);
	expect(body.data.map((title) => title.id)).toEqual(["movie-r-source", "movie-r", "movie-g"]);
	expect(body.total).toBe(3);
});

test("a restricted profile gets a not-found answer for the artwork options of a title above its ceiling", async () => {
	stubs.push(stubSignedInSession("user-1"));
	offerLogo();

	const response = await get("/metadata/movie-r/image-candidates", "profile-kids");

	expect(response.status).toBe(404);
	expect(((await response.json()) as { code: string }).code).toBe("entity.not_found");
});

test("an unrestricted profile receives the artwork options of a title above a restricted ceiling", async () => {
	stubs.push(stubSignedInSession("user-2"));
	offerLogo();

	const response = await get("/metadata/movie-r/image-candidates", "profile-adult");
	const body = (await response.json()) as Array<{ type: string; url: string; providerId: string }>;

	expect(response.status).toBe(200);
	expect(body).toHaveLength(1);
	expect(body[0]).toMatchObject({ providerId: "tmdb", type: "logo", url: "https://image.example/logo.png" });
});
