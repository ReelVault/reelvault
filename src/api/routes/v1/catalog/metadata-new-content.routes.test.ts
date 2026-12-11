import { afterEach, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { responseCacheMiddleware } from "@/api/middleware/cache/response-cache.middleware";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets, rateLimitMiddleware } from "@/api/middleware/http/rate-limit.middleware";
import { systemSettingsStore } from "@/config/system-settings.store";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import {
	insertEpisodes,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertMovies,
	insertProfiles,
	insertSeasons,
	insertUsers,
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
const DAY = 86_400_000;
let now: number;

interface BadgeDto {
	id: string;
	latestMediaCreatedAt: string | null;
	newContent: "title" | "episodes" | null;
}

function listRequest(): Request {
	return new Request("http://localhost/v1/metadata?limit=10", {
		headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
	});
}

function detailsRequest(metadataId: string): Request {
	return new Request(`http://localhost/v1/metadata/${metadataId}`, {
		headers: { authorization: "Bearer test" },
	});
}

function detailsViewRequest(metadataId: string): Request {
	return new Request(`http://localhost/v1/metadata/${metadataId}/details-view`, {
		headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
	});
}

beforeEach(async () => {
	stubs.push(stubSignedInSession("user-1"));
	clearRateLimitBuckets();
	invalidateResponseBodies();
	systemSettingsStore.setRuntimeValue("catalog.newContentWindowDays", 14);
	// SQLite timestamp columns store whole seconds.
	now = Math.floor(Date.now() / 1000) * 1000;

	await insertUsers(client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Ann" });
	await insertLibraries(client(), { id: "lib", name: "Movies and shows", type: "movies" });

	await insertMetadata(client(), [
		{
			id: "movie-new",
			stableKey: "movie-new",
			title: "Just added",
			type: "movie",
			releaseDate: "2026-01-01",
			createdAt: new Date(now - 60_000),
			latestMediaCreatedAt: new Date(now - 30_000),
		},
		{
			id: "series-update",
			stableKey: "series-update",
			title: "Long-running show",
			type: "tv_show",
			releaseDate: "2020-01-01",
			createdAt: new Date(now - 200 * DAY),
			latestMediaCreatedAt: new Date(now - 2 * DAY),
		},
		{
			id: "movie-old-media",
			stableKey: "movie-old-media",
			title: "Old media",
			type: "movie",
			releaseDate: "2019-01-01",
			createdAt: new Date(now - 300 * DAY),
			latestMediaCreatedAt: new Date(now - 40 * DAY),
		},
		{
			id: "movie-no-media",
			stableKey: "movie-no-media",
			title: "No files",
			type: "movie",
			releaseDate: "2018-01-01",
			createdAt: new Date(now - 400 * DAY),
			latestMediaCreatedAt: null,
		},
	]);
	await insertMovies(client(), [
		{ id: "movie-row-new", stableKey: "movie-new", metadataId: "movie-new" },
		{ id: "movie-row-old", stableKey: "movie-old-media", metadataId: "movie-old-media" },
		{ id: "movie-row-no-media", stableKey: "movie-no-media", metadataId: "movie-no-media" },
	]);
	await insertSeasons(client(), { id: "season-1", stableKey: "season-1", metadataId: "series-update", seasonNumber: 1 });
	await insertEpisodes(client(), {
		id: "episode-1",
		stableKey: "episode-1",
		seasonId: "season-1",
		episodeNumber: 1,
		title: "New episode",
	});
	await insertMediaFiles(client(), [
		{
			id: "mf-new",
			libraryId: "lib",
			metadataId: "movie-new",
			movieId: "movie-row-new",
			filePath: "/new.mkv",
			fileName: "new.mkv",
		},
		{
			id: "mf-old",
			libraryId: "lib",
			metadataId: "movie-old-media",
			movieId: "movie-row-old",
			filePath: "/old.mkv",
			fileName: "old.mkv",
		},
		{
			id: "mf-episode",
			libraryId: "lib",
			metadataId: "series-update",
			episodeId: "episode-1",
			filePath: "/episode.mkv",
			fileName: "episode.mkv",
		},
	]);
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	systemSettingsStore.clearRuntimeValues();
	invalidateResponseBodies();
	clearRateLimitBuckets();
});

async function badgesById(): Promise<Map<string, BadgeDto>> {
	const response = await app.handle(listRequest());
	expect(response.status).toBe(200);

	const body = (await response.json()) as { data: BadgeDto[] };

	return new Map(body.data.map((item) => [item.id, item]));
}

test("the list badges a newly added title and a series episode but not an old media file", async () => {
	const badges = await badgesById();

	expect(badges.get("movie-new")?.newContent).toBe("title");
	expect(badges.get("series-update")?.newContent).toBe("episodes");
	expect(badges.get("movie-old-media")?.newContent).toBeNull();
});

test("the list exposes the newest media timestamp as ISO text", async () => {
	const badges = await badgesById();

	expect(badges.get("movie-new")?.latestMediaCreatedAt).toBe(new Date(now - 30_000).toISOString());
});

test("a zero-day window removes badges from the list without hiding titles", async () => {
	systemSettingsStore.setRuntimeValue("catalog.newContentWindowDays", 0);
	invalidateResponseBodies();

	const badges = await badgesById();

	expect([...badges.keys()].toSorted()).toEqual(["movie-new", "movie-old-media", "series-update"]);
	expect(badges.get("movie-new")?.newContent).toBeNull();
	expect(badges.get("series-update")?.newContent).toBeNull();
});

test("the details DTO carries the badge and a title without media carries neither", async () => {
	const withMedia = await app.handle(detailsRequest("movie-new"));
	const withoutMedia = await app.handle(detailsRequest("movie-no-media"));

	expect(withMedia.status).toBe(200);
	expect(withoutMedia.status).toBe(200);
	expect(await withMedia.json()).toMatchObject({
		id: "movie-new",
		newContent: "title",
		latestMediaCreatedAt: new Date(now - 30_000).toISOString(),
	});
	expect(await withoutMedia.json()).toMatchObject({ id: "movie-no-media", newContent: null, latestMediaCreatedAt: null });
});

test("the aggregated details view carries the badge on its metadata", async () => {
	const response = await app.handle(detailsViewRequest("series-update"));

	expect(response.status).toBe(200);
	const body = (await response.json()) as { metadata: BadgeDto };
	expect(body.metadata.newContent).toBe("episodes");
});

test("the similar list badges a series episode when the request does not project createdAt", async () => {
	await insertMetadata(client(), {
		id: "series-other",
		stableKey: "series-other",
		title: "Another show",
		type: "tv_show",
		releaseDate: "2021-01-01",
		createdAt: new Date(now - 200 * DAY),
		latestMediaCreatedAt: new Date(now - 2 * DAY),
	});

	const response = await app.handle(
		new Request("http://localhost/v1/metadata/series-update/similar?fields=id,type,title,latestMediaCreatedAt,newContent", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(200);
	const body = (await response.json()) as { data: BadgeDto[] };
	const badges = new Map(body.data.map((item) => [item.id, item]));
	expect(badges.get("series-other")).toMatchObject({
		newContent: "episodes",
		latestMediaCreatedAt: new Date(now - 2 * DAY).toISOString(),
	});
});
