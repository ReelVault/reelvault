import { afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import { insertCompanies, insertGenres, insertMetadata } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { metadataRoutes } from "./metadata.routes";
import { searchRoutes } from "./search.routes";

interface SearchPage {
	data: Array<{ type?: string; id: string; title: string; subtitle?: string; year?: number; imagePath?: string; score?: number }>;
	page: number;
	limit: number;
	total: number;
	totalPages: number;
	hasMore: boolean;
}

const app = new Elysia({ prefix: "/v1" }).use(domainErrorsMiddleware).use(searchRoutes).use(metadataRoutes);
const { client } = useTestDatabase();
const stubs: MethodStub[] = [];

beforeEach(() => {
	clearRateLimitBuckets();
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
});

async function get(path: string) {
	const response = await app.handle(new Request(`http://localhost${path}`, { headers: { authorization: "Bearer test" } }));

	return { status: response.status, body: (await response.json()) as SearchPage & { code?: string } };
}

async function seedGenresAndCompanies() {
	await insertGenres(client(), [{ id: "genre-1", stableKey: "genre:matrix", name: "Matrix Genre" }]);
	await insertCompanies(client(), [{ id: "company-1", stableKey: "company:matrix", name: "Matrix Studios" }]);
}

test("GET /v1/search refuses an anonymous caller", async () => {
	const { status, body } = await get("/v1/search?q=matrix");

	expect(status).toBe(401);
	expect(body.code).toBe("auth.session_invalid");
});

test("GET /v1/search requires an active profile on an account with a restricted profile", async () => {
	stubs.push(stubSignedInSession("user-gated"));
	await client().insert(schema.users).values({ id: "user-gated", name: "Gated", email: "gated@example.com", emailVerified: true });
	await client().insert(schema.profiles).values({ id: "profile-gated", userId: "user-gated", name: "Kids", pin: "stored-pin" });

	const { status, body } = await get("/v1/search?q=matrix");

	expect(status).toBe(401);
	expect(body.code).toBe("auth.profile_required");
});

test("GET /v1/search accepts comma-separated and repeated type filters", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await seedGenresAndCompanies();

	const comma = await get("/v1/search?q=matrix&types=genre,company");
	const repeated = await get("/v1/search?q=matrix&types=genre&types=company");

	expect(comma.status).toBe(200);
	expect(comma.body.data.map((hit) => hit.type)).toEqual(["genre", "company"]);
	expect(repeated.status).toBe(200);
	expect(repeated.body.data.map((hit) => hit.type)).toEqual(["genre", "company"]);
});

test("GET /v1/search projects only the requested card fields", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await seedGenresAndCompanies();

	const { status, body } = await get("/v1/search?q=matrix&types=genre&fields=id,title");

	expect(status).toBe(200);
	expect(body.data).toEqual([{ id: "genre-1", title: "Matrix Genre" }]);
});

test("GET /v1/search accepts queries at both length boundaries", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const shortest = await get("/v1/search?q=ab");
	const longest = await get(`/v1/search?q=${"x".repeat(200)}`);

	expect(shortest.status).toBe(200);
	expect(shortest.body.data).toEqual([]);
	expect(longest.status).toBe(200);
	expect(longest.body.data).toEqual([]);
});

test("GET /v1/search refuses queries outside 2–200 characters", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const tooShort = await get(`/v1/search?q=${encodeURIComponent("a")}`);
	const tooLong = await get(`/v1/search?q=${"x".repeat(201)}`);

	expect(tooShort.status).toBe(400);
	expect(tooShort.body.code).toBe("validation.invalid_request");
	expect(tooLong.status).toBe(400);
	expect(tooLong.body.code).toBe("validation.invalid_request");
});

test("GET /v1/search refuses an unknown result type with a validation code", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await get(`/v1/search?q=matrix&types=${encodeURIComponent("movie,bogus")}`);

	expect(response.status).toBe(400);
	expect(response.body.code).toBe("validation.invalid_search_type");
});

test("GET /v1/search pages the ranked union in SQL", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertMetadata(client(), [
		{ stableKey: "movie:matrix", title: "Matrix", type: "movie", releaseDate: "1999-03-31" },
		{ stableKey: "movie:matrix-two", title: "Matrix Two", type: "movie", releaseDate: "2003-01-01" },
		{ stableKey: "movie:matrix-three", title: "Matrix Three", type: "movie", releaseDate: "2003-01-01" },
	]);

	const { status, body } = await get("/v1/search?q=matrix&page=2&limit=1");

	expect(status).toBe(200);
	expect(body).toMatchObject({ page: 2, limit: 1, total: 3, totalPages: 3, hasMore: true });
	expect(body.data.map((hit) => hit.title)).toEqual(["Matrix Two"]);
});
