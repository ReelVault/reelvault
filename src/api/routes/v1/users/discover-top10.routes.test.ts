import { afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { responseCacheMiddleware } from "@/api/middleware/cache/response-cache.middleware";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { discoverTop10Service } from "@/services/users/discover/discover-top10.service";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertMovieMediaFile } from "../../../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { insertProfiles, insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { discoverRoutes } from "./discover.routes";

interface Top10Body {
	window: string;
	since: string;
	generatedAt: string;
	items: Array<{
		rank: number;
		plays: number;
		metadata: {
			id: string;
			title: string;
			type: string;
			releaseDate: string;
			images?: Array<{ imageType: string; data: { id: string } }>;
			state?: { inDefaultList: boolean; status: string; progressPercent: number | null };
		};
	}>;
	code?: string;
}

const app = new Elysia({ prefix: "/v1" }).use(domainErrorsMiddleware).use(responseCacheMiddleware).use(discoverRoutes);
const db = useTestDatabase();
const stubs: MethodStub[] = [];

function signIn(userId = "user-1"): void {
	stubs.push(stubSignedInSession(userId));
}

function get(path: string, profileId = "profile-1"): Promise<Response> {
	const headers: Record<string, string> = { authorization: "Bearer test" };
	if (profileId) headers["x-profile-id"] = profileId;

	return app.handle(new Request(`http://localhost${path}`, { headers }));
}

async function complete(sessionId: string, metadataId: string, mediaFileId: string): Promise<void> {
	await db
		.client()
		.insert(schema.playbackEvents)
		.values({
			id: `event-${sessionId}`,
			profileId: "profile-1",
			mediaFileId,
			metadataId,
			sessionId,
			eventKind: "complete",
			createdAt: new Date(Date.now() - 60_000),
		});
}

beforeEach(async () => {
	invalidateResponseBodies();
	clearRateLimitBuckets();
	profilesRepository.invalidateCached("profile-1");
	await insertUsers(db.client(), [
		{ id: "user-1", name: "Ada", email: "ada@example.test", emailVerified: true },
		{ id: "user-2", name: "Bob", email: "bob@example.test", emailVerified: true },
	]);
	await insertProfiles(db.client(), [{ id: "profile-1", userId: "user-1", name: "Main" }]);
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	invalidateResponseBodies();
	clearRateLimitBuckets();
	profilesRepository.invalidateCached("profile-1");
});

test("refuses anonymous and profileless ranking requests", async () => {
	const anonymous = await get("/v1/discover/popular?window=week");
	signIn("user-2");
	const profiless = await get("/v1/discover/popular?window=week");

	expect(anonymous.status).toBe(401);
	expect(((await anonymous.json()) as Top10Body).code).toBe("auth.session_invalid");
	expect(profiless.status).toBe(401);
	expect(((await profiless.json()) as Top10Body).code).toBe("auth.profile_required");
});

test("returns an empty ranking with the defaults when nothing completed in the window", async () => {
	signIn();

	const response = await get("/v1/discover/popular");
	const body = (await response.json()) as Top10Body;

	expect(response.status).toBe(200);
	expect(body.window).toBe("week");
	expect(body.items).toEqual([]);
	expect(Number.isNaN(Date.parse(body.since))).toBe(false);
	expect(Number.isNaN(Date.parse(body.generatedAt))).toBe(false);
});

test("rejects an unknown window, an unknown type and a fractional limit", async () => {
	signIn();

	const badWindow = await get("/v1/discover/popular?window=year");
	const badType = await get("/v1/discover/popular?type=episode");
	const badLimit = await get("/v1/discover/popular?limit=1.5");

	expect(badWindow.status).toBe(400);
	expect(badType.status).toBe(400);
	expect(badLimit.status).toBe(400);
});

test("ranks completed plays by count with deterministic ranks and metadata cards", async () => {
	signIn();
	const firstFile = await insertMovieMediaFile(db.client(), "/top10/first.mkv", "movie-first");
	const secondFile = await insertMovieMediaFile(db.client(), "/top10/second.mkv", "movie-second");
	await complete("s-1", "movie-first", firstFile);
	await complete("s-2", "movie-first", firstFile);
	await complete("s-3", "movie-second", secondFile);

	const response = await get("/v1/discover/popular?window=week&type=movie&limit=10");
	const body = (await response.json()) as Top10Body;

	expect(response.status).toBe(200);
	expect(body.window).toBe("week");
	expect(body.items.map((item) => [item.rank, item.plays, item.metadata.id])).toEqual([
		[1, 2, "movie-first"],
		[2, 1, "movie-second"],
	]);
	expect(body.items[0]?.metadata).toMatchObject({
		title: "movie-first",
		type: "movie",
		releaseDate: "2020-01-01",
	});
});

test("projects the metadata cards to the requested fields", async () => {
	signIn();
	const fileId = await insertMovieMediaFile(db.client(), "/top10/projected.mkv", "movie-projected");
	await complete("s-projected", "movie-projected", fileId);

	const response = await get("/v1/discover/popular?fields=id,title");
	const body = (await response.json()) as Top10Body;

	expect(response.status).toBe(200);
	expect(body.items[0]?.rank).toBe(1);
	expect(body.items[0]?.plays).toBe(1);
	expect(Object.keys(body.items[0]?.metadata ?? {}).toSorted()).toEqual(["id", "title"]);
	expect(body.items[0]?.metadata.id).toBe("movie-projected");
	expect(body.items[0]?.metadata.title).toBe("movie-projected");
});

test("adds the profile's watch state to the metadata cards with include=state", async () => {
	signIn();
	const fileId = await insertMovieMediaFile(db.client(), "/top10/state.mkv", "movie-state");
	await complete("s-state", "movie-state", fileId);

	const response = await get("/v1/discover/popular?fields=id,title&include=state");
	const body = (await response.json()) as Top10Body;

	expect(response.status).toBe(200);
	expect(body.items[0]?.metadata.id).toBe("movie-state");
	expect(body.items[0]?.metadata.state).toEqual({ inDefaultList: false, status: "unwatched", progressPercent: null });
});

test("leaves watch state out of the metadata cards unless it is asked for", async () => {
	signIn();
	const fileId = await insertMovieMediaFile(db.client(), "/top10/plain.mkv", "movie-plain");
	await complete("s-plain", "movie-plain", fileId);

	const response = await get("/v1/discover/popular");
	const body = (await response.json()) as Top10Body;

	expect(response.status).toBe(200);
	expect(body.items[0]?.metadata).not.toHaveProperty("state");
	expect(body.items[0]?.metadata.type).toBe("movie");
	expect(body.items[0]?.metadata.releaseDate).toBe("2020-01-01");
});

test("refuses an over-large and an under-small limit and accepts the 1–50 bounds", async () => {
	signIn();
	for (const id of ["movie-a", "movie-b"]) {
		const fileId = await insertMovieMediaFile(db.client(), `/top10/${id}.mkv`, id);
		await complete(`s-${id}`, id, fileId);
	}

	const high = await get("/v1/discover/popular?limit=51");
	const low = await get("/v1/discover/popular?limit=0");
	const atMinimum = (await (await get("/v1/discover/popular?limit=1")).json()) as Top10Body;
	const atMaximum = (await (await get("/v1/discover/popular?limit=50")).json()) as Top10Body;

	expect(high.status).toBe(400);
	expect(((await high.json()) as Top10Body).code).toBe("validation.invalid_request");
	expect(low.status).toBe(400);
	expect(((await low.json()) as Top10Body).code).toBe("validation.invalid_request");
	expect(atMinimum.items.map((item) => item.metadata.id)).toEqual(["movie-a"]);
	expect(atMaximum.items.map((item) => item.metadata.id)).toEqual(["movie-a", "movie-b"]);
});

test("keeps included images and drops genres and rating from the cards", async () => {
	signIn();
	const fileId = await insertMovieMediaFile(db.client(), "/top10/included.mkv", "movie-included");
	await complete("s-included", "movie-included", fileId);
	await db.client().insert(schema.genres).values({ id: "genre-drama", stableKey: "genre-drama", name: "Drama" });
	await db.client().insert(schema.metadataGenres).values({ metadataId: "movie-included", genreId: "genre-drama" });
	await db.client().insert(schema.images).values({
		id: "image-poster-included",
		stableKey: "poster:movie-included",
		localPath: "/images/movie-included.jpg",
		contentType: "image/jpeg",
	});
	await db
		.client()
		.insert(schema.metadataImages)
		.values({ metadataId: "movie-included", imageId: "image-poster-included", imageType: "poster" });
	await db
		.client()
		.insert(schema.metadataRatings)
		.values({ metadataId: "movie-included", source: "tmdb", value: 8, votes: 120, maxValue: 10 });

	const response = await get("/v1/discover/popular?window=week&include=images");
	const body = (await response.json()) as Top10Body;
	const metadata = body.items[0]?.metadata;

	expect(response.status).toBe(200);
	expect(metadata?.images?.map((image) => [image.imageType, image.data.id])).toEqual([["poster", "image-poster-included"]]);
	expect(metadata).not.toHaveProperty("genres");
	expect(metadata).not.toHaveProperty("rating");
});

test("the response is cached privately and revalidated after invalidation", async () => {
	signIn();
	const fileId = await insertMovieMediaFile(db.client(), "/top10/cache.mkv", "movie-cache");
	await complete("s-cache", "movie-cache", fileId);
	const realGetTop10 = discoverTop10Service.getTop10.bind(discoverTop10Service);
	let reads = 0;
	stubs.push(
		stubMethod(discoverTop10Service, "getTop10", () => {
			reads++;

			return realGetTop10({ window: "week" });
		}),
	);

	const first = await get("/v1/discover/popular?window=week");
	const second = await get("/v1/discover/popular?window=week");

	expect(first.status).toBe(200);
	expect(first.headers.get("Cache-Control")).toBe("private, no-cache");
	expect(first.headers.get("Vary")).toBe("Accept-Encoding, Cookie");
	expect(reads).toBe(1);
	expect(await second.json()).toEqual(await first.json());

	invalidateResponseBodies();
	await get("/v1/discover/popular?window=week");
	expect(reads).toBe(2);
});
