import { afterAll, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/rate-limit.middleware";
import { profilePreferencesRepository } from "@/repositories/profile-preferences.repository";
import { stubSignedInSession } from "../../../../tests/helpers/better-auth-session.helper";
import {
	insertEpisodes,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertProfiles,
	insertSeasons,
	insertUsers,
} from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { metadataRoutes } from "./metadata.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(metadataRoutes);
const { client } = useTestDatabase();

afterAll(() => clearRateLimitBuckets());

beforeEach(async () => {
	clearRateLimitBuckets();
	await insertUsers(client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Ann" });
	await profilePreferencesRepository.reset({ profileId: "profile-1" });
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

function upNextRequest(metadataId: string, query = ""): Request {
	return new Request(`http://localhost/metadata/${metadataId}/up-next${query}`, {
		headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
	});
}

test("up-next answers with a data envelope of effective-order episodes", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(upNextRequest("show-1"));

	expect(response.status).toBe(200);
	const body = (await response.json()) as { data: Array<{ episodeId: string; mediaFileId: string; reason: string }> };
	expect(body.data.map((entry) => entry.episodeId)).toEqual(["e-1", "e-2", "e-3", "e-4", "e-5"]);
	expect(body.data[0]?.mediaFileId).toBe("mf-1");
	expect(body.data[0]?.reason).toBe("unwatched");
});

test("up-next clamps an out-of-range limit to the 3–5 window", async () => {
	stubSignedInSession("user-1");

	const small = await app.handle(upNextRequest("show-1", "?limit=1"));
	const large = await app.handle(upNextRequest("show-1", "?limit=99"));

	expect(((await small.json()) as { data: unknown[] }).data).toHaveLength(3);
	expect(((await large.json()) as { data: unknown[] }).data).toHaveLength(5);
});

test("up-next reports a missing title with the entity not-found code", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(upNextRequest("show-missing"));

	expect(response.status).toBe(404);
	expect((await response.json()) as { code: string }).toMatchObject({ code: "entity.not_found" });
});

test("up-next is limited to 30 requests per minute", async () => {
	stubSignedInSession("user-1");
	for (let index = 0; index < 30; index++) await app.handle(upNextRequest("show-1"));

	const response = await app.handle(upNextRequest("show-1"));

	expect(response.status).toBe(429);
	expect((await response.json()) as { code: string }).toMatchObject({ code: "rate_limit.exceeded" });
});

function neighborsRequest(episodeId: string): Request {
	return new Request(`http://localhost/metadata/show-1/episodes/${episodeId}/neighbors`, {
		headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
	});
}

test("neighbors answers with the previous and next episode of the requested one", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(neighborsRequest("e-3"));

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		metadataId: "show-1",
		episodeId: "e-3",
		previous: { episodeId: "e-2", mediaFileId: "mf-2" },
		next: { episodeId: "e-4", mediaFileId: "mf-4" },
	});
});

test("neighbors refuses an episode outside the series", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(neighborsRequest("e-foreign"));

	expect(response.status).toBe(404);
	expect((await response.json()) as { code: string }).toMatchObject({ code: "entity.not_found" });
});

test("neighbors is limited to 30 requests per minute", async () => {
	stubSignedInSession("user-1");
	for (let index = 0; index < 30; index++) await app.handle(neighborsRequest("e-2"));

	const response = await app.handle(neighborsRequest("e-2"));

	expect(response.status).toBe(429);
	expect((await response.json()) as { code: string }).toMatchObject({ code: "rate_limit.exceeded" });
});

function progressRequest(metadataId: string): Request {
	return new Request(`http://localhost/metadata/${metadataId}/progress`, {
		headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
	});
}

test("progress answers with watched and total counts and the next episode", async () => {
	stubSignedInSession("user-1");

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
	stubSignedInSession("user-1");

	const response = await app.handle(progressRequest("show-missing"));

	expect(response.status).toBe(404);
	expect((await response.json()) as { code: string }).toMatchObject({ code: "entity.not_found" });
});

test("progress is limited to 30 requests per minute", async () => {
	stubSignedInSession("user-1");
	for (let index = 0; index < 30; index++) await app.handle(progressRequest("show-1"));

	const response = await app.handle(progressRequest("show-1"));

	expect(response.status).toBe(429);
	expect((await response.json()) as { code: string }).toMatchObject({ code: "rate_limit.exceeded" });
});
