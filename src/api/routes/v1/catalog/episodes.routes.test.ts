import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { episodesService } from "@/services/catalog/episodes.service";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import {
	insertEpisodes,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertPlaybackProgress,
	insertProfiles,
	insertSeasons,
	insertUsers,
} from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { episodesRoutes } from "./episodes.routes";
import { seasonsRoutes } from "./seasons.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(episodesRoutes).use(seasonsRoutes);
const { client } = useTestDatabase();
const stubs: MethodStub[] = [];

afterAll(() => clearRateLimitBuckets());

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

beforeEach(async () => {
	clearRateLimitBuckets();
	await insertUsers(client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Ann" });
	await insertLibraries(client(), { id: "lib-tv", name: "TV", type: "tv_shows" });
	await insertMetadata(client(), { id: "show-1", stableKey: "show-1", title: "Show", type: "tv_show", releaseDate: "2026-01-01" });
	await insertSeasons(client(), { id: "season-1", stableKey: "season-1", metadataId: "show-1", seasonNumber: 1 });
	await insertEpisodes(client(), { id: "e-1", stableKey: "e-1", seasonId: "season-1", episodeNumber: 1, title: "Pilot" });
	await insertMediaFiles(client(), {
		id: "mf-1",
		libraryId: "lib-tv",
		metadataId: "show-1",
		episodeId: "e-1",
		filePath: "/tv/e1.mkv",
		fileName: "e1.mkv",
	});
});

function episodeRequest(query = ""): Request {
	return new Request(`http://localhost/episodes/e-1${query}`, {
		headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
	});
}

interface EpisodeBody {
	id: string;
	title: string | null;
	mediaFiles?: Array<{ id: string }>;
	state?: { status: string; progressPercent: number | null };
	actions?: { play?: { allowed: boolean }; edit?: { allowed: boolean } };
}

function refreshRequest(path: string, body?: unknown): Request {
	return new Request(`http://localhost${path}`, {
		method: "POST",
		headers: {
			authorization: "Bearer test",
			"x-profile-id": "profile-1",
			...(body === undefined ? {} : { "content-type": "application/json" }),
		},
		body: body === undefined ? null : JSON.stringify(body),
	});
}

test("an episode answers its core row without media files, state or actions", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(episodeRequest());
	const body = (await response.json()) as EpisodeBody;

	expect(response.status).toBe(200);
	expect(body.id).toBe("e-1");
	expect(body.title).toBe("Pilot");
	expect(body).not.toHaveProperty("mediaFiles");
	expect(body).not.toHaveProperty("state");
	expect(body).not.toHaveProperty("actions");
});

test("include=mediaFiles adds only the episode's media files", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(episodeRequest("?include=mediaFiles"));
	const body = (await response.json()) as EpisodeBody;

	expect(response.status).toBe(200);
	expect(body.mediaFiles?.map((file) => file.id)).toEqual(["mf-1"]);
	expect(body).not.toHaveProperty("state");
	expect(body).not.toHaveProperty("actions");
});

test("include=state adds the profile's in-progress state at half the episode", async () => {
	stubSignedInSession("user-1");
	await insertPlaybackProgress(client(), { profileId: "profile-1", mediaFileId: "mf-1", position: 500, duration: 1000, completed: false });

	const response = await app.handle(episodeRequest("?include=state"));
	const body = (await response.json()) as EpisodeBody;

	expect(response.status).toBe(200);
	expect(body.state).toEqual({ status: "in_progress", progressPercent: 50 });
	expect(body).not.toHaveProperty("mediaFiles");
	expect(body).not.toHaveProperty("actions");
});

test("include=state reports an unwatched episode with no percent when the profile has no progress", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(episodeRequest("?include=state"));
	const body = (await response.json()) as EpisodeBody;

	expect(response.status).toBe(200);
	expect(body.state).toEqual({ status: "unwatched", progressPercent: null });
});

test("include=actions adds the play decision for the episode's files and refuses editing without the permission", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(episodeRequest("?include=actions"));
	const body = (await response.json()) as EpisodeBody;

	expect(response.status).toBe(200);
	expect(body.actions?.play).toEqual({ allowed: true });
	expect(body.actions?.edit?.allowed).toBe(false);
	expect(body).not.toHaveProperty("mediaFiles");
	expect(body).not.toHaveProperty("state");
});

test("an unknown include name is refused with validation.invalid_include", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(episodeRequest("?include=secrets"));

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_include" });
});

test("a season still answers its full row", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(
		new Request("http://localhost/seasons/season-1", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);
	const body = (await response.json()) as { id: string; metadataId: string; seasonNumber: number };

	expect(response.status).toBe(200);
	expect(body).toEqual(expect.objectContaining({ id: "season-1", metadataId: "show-1", seasonNumber: 1 }));
});

test("an images-scope refresh calls refreshImage instead of refresh", async () => {
	stubs.push(stubSignedInSession("user-1", "admin"));
	const allRefresh = stubMethod(episodesService, "refresh", async () => await episodesService.getById("e-1"));
	const imageRefresh = stubMethod(episodesService, "refreshImage", async () => await episodesService.getById("e-1"));
	stubs.push(allRefresh, imageRefresh);

	const response = await app.handle(refreshRequest("/episodes/e-1/refresh", { scope: "images" }));
	const body = (await response.json()) as EpisodeBody;

	expect(response.status).toBe(200);
	expect(body.id).toBe("e-1");
	expect(imageRefresh.calls).toEqual([["e-1"]]);
	expect(allRefresh.calls).toEqual([]);
});

test("an all-scope refresh calls refresh instead of refreshImage", async () => {
	stubs.push(stubSignedInSession("user-1", "admin"));
	const allRefresh = stubMethod(episodesService, "refresh", async () => await episodesService.getById("e-1"));
	const imageRefresh = stubMethod(episodesService, "refreshImage", async () => await episodesService.getById("e-1"));
	stubs.push(allRefresh, imageRefresh);

	const response = await app.handle(refreshRequest("/episodes/e-1/refresh", { scope: "all" }));
	const body = (await response.json()) as EpisodeBody;

	expect(response.status).toBe(200);
	expect(body.id).toBe("e-1");
	expect(allRefresh.calls).toEqual([["e-1"]]);
	expect(imageRefresh.calls).toEqual([]);
});

test("the separate refresh-image route is gone", async () => {
	stubs.push(stubSignedInSession("user-1", "admin"));

	const response = await app.handle(refreshRequest("/episodes/e-1/refresh-image"));

	expect(response.status).toBe(404);
});
