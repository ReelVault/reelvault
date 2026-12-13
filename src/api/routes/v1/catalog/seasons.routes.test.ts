import { afterAll, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import {
	insertEpisodes,
	insertGenres,
	insertMetadata,
	insertProfiles,
	insertSeasons,
	insertUsers,
} from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { genreRoutes } from "./genres.routes";
import { seasonsRoutes } from "./seasons.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(seasonsRoutes).use(genreRoutes);
const { client } = useTestDatabase();

afterAll(() => clearRateLimitBuckets());

beforeEach(async () => {
	clearRateLimitBuckets();
	await insertUsers(client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Ann" });
	await insertMetadata(client(), { id: "show-1", stableKey: "show-1", title: "Show", type: "tv_show", releaseDate: "2026-01-01" });
	await client()
		.insert(schema.images)
		.values({ id: "img-1", stableKey: "img-1", localPath: "/img/season-poster.jpg", contentType: "image/jpeg" });
	await insertSeasons(client(), [
		{ id: "season-1", stableKey: "season-1", metadataId: "show-1", seasonNumber: 1, imageId: "img-1" },
		{ id: "season-2", stableKey: "season-2", metadataId: "show-1", seasonNumber: 2 },
	]);
	await insertEpisodes(
		client(),
		Array.from({ length: 21 }, (_, index) => ({
			id: `e-${index + 1}`,
			stableKey: `e-${index + 1}`,
			seasonId: "season-1",
			episodeNumber: index + 1,
			title: `Episode ${index + 1}`,
		})),
	);
	await insertGenres(client(), { id: "genre-1", stableKey: "genre-1", name: "Drama" });
});

function seasonRequest(seasonId = "season-1", query = ""): Request {
	return new Request(`http://localhost/seasons/${seasonId}${query}`, {
		headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
	});
}

interface SeasonBody {
	id: string;
	metadataId: string;
	seasonNumber: number;
	episodes?: { data: Array<{ id: string }>; hasMore: boolean };
	images?: Array<{ imageType: string; data: { id: string } | null }>;
}

test("a season answers exactly its core row without episodes or images", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(seasonRequest());
	const body = (await response.json()) as SeasonBody;

	expect(response.status).toBe(200);
	expect(Object.keys(body).toSorted().join(",")).toBe(
		"airDate,createdAt,id,imageId,metadataId,name,overview,seasonNumber,stableKey,status,updatedAt",
	);
	expect(body.id).toBe("season-1");
	expect(body.metadataId).toBe("show-1");
	expect(body.seasonNumber).toBe(1);
});

test("include=episodes adds the first page of twenty episodes and reports more", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(seasonRequest("season-1", "?include=episodes"));
	const body = (await response.json()) as SeasonBody;

	expect(response.status).toBe(200);
	expect(body.episodes?.data).toHaveLength(20);
	expect(body.episodes?.data[0]?.id).toBe("e-1");
	expect(body.episodes?.data[19]?.id).toBe("e-20");
	expect(body.episodes?.hasMore).toBe(true);
	expect(body).not.toHaveProperty("images");
});

test("include=images adds the season's poster image", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(seasonRequest("season-1", "?include=images"));
	const body = (await response.json()) as SeasonBody;

	expect(response.status).toBe(200);
	expect(body.images).toHaveLength(1);
	expect(body.images?.[0]?.imageType).toBe("poster");
	expect(body.images?.[0]?.data?.id).toBe("img-1");
	expect(body).not.toHaveProperty("episodes");
});

test("include=images leaves a season without a poster imageless", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(seasonRequest("season-2", "?include=images"));
	const body = (await response.json()) as SeasonBody;

	expect(response.status).toBe(200);
	expect(body.images).toEqual([]);
});

test("an unknown include name is refused with validation.invalid_include", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(seasonRequest("season-1", "?include=secrets"));
	const body = (await response.json()) as { code: string };

	expect(response.status).toBe(400);
	expect(body.code).toBe("validation.invalid_include");
});

test("a genre still answers its full row", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(
		new Request("http://localhost/genres/genre-1", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);
	const body = (await response.json()) as { id: string; name: string };

	expect(response.status).toBe(200);
	expect(Object.keys(body).toSorted().join(",")).toBe("createdAt,id,name,stableKey,updatedAt");
	expect(body.id).toBe("genre-1");
	expect(body.name).toBe("Drama");
});
