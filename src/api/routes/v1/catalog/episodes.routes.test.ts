import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import { eq } from "drizzle-orm";
import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { episodesService } from "@/services/catalog/episodes.service";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import {
	insertEpisodes,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertPlaybackProgress,
	insertProfilePolicies,
	insertProfiles,
	insertSeasons,
	insertUsers,
} from "../../../../../tests/helpers/rows.fixture";
import { countStatements } from "../../../../../tests/helpers/statement-count.helper";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { episodesRoutes } from "./episodes.routes";
import { seasonsRoutes } from "./seasons.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(episodesRoutes).use(seasonsRoutes);
const { client, sqlite } = useTestDatabase();

/** Statements that read the episode row itself, whatever the surrounding auth/profile reads did. */
function episodeStatements(statements: string[]): string[] {
	return statements.filter((statement) => statement.includes('"episodes"'));
}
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

function episodeRequest(query = "", id = "e-1", profileId = "profile-1"): Request {
	return new Request(`http://localhost/episodes/${id}${query}`, {
		headers: { authorization: "Bearer test", "x-profile-id": profileId },
	});
}

interface EpisodeBody {
	id: string;
	title: string | null;
	mediaFiles?: Array<{ id: string }>;
	preferredMediaFileId?: string | null;
	state?: { status: string; progressPercent: number | null };
	actions?: { play?: { allowed: boolean; code?: string }; edit?: { allowed: boolean } };
}

interface EpisodePageBody {
	data: Array<{ id: string; title?: string | null }>;
	page: number;
	limit: number;
	total: number;
	totalPages: number;
	hasMore: boolean;
	nextCursor?: string;
}

function episodeListRequest(query = "", profileId: string | undefined = "profile-1"): Request {
	const headers: Record<string, string> = { authorization: "Bearer test" };
	if (profileId !== undefined) headers["x-profile-id"] = profileId;

	return new Request(`http://localhost/episodes${query.length > 0 ? `?${query}` : ""}`, { headers });
}

async function setManualOrder(episodeIds: string[]): Promise<void> {
	await profilePreferencesRepository.setSeriesEpisodeOrder({
		profileId: "profile-1",
		metadataId: "show-1",
		ordering: { mode: "manual", episodeIds },
	});
}

async function insertKidsPolicy(): Promise<void> {
	await insertProfilePolicies(client(), {
		id: "policy-kids",
		name: "Kids",
		rules: { "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"], "content.includeUnrated": false },
	});
	await insertProfiles(client(), { id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });
}

async function setShowRating(rating: string): Promise<void> {
	await client().update(schema.metadata).set({ contentRating: rating }).where(eq(schema.metadata.id, "show-1"));
}

/** Adds two later episodes and puts them before the seeded pilot in the profile's manual order. */
async function seedManualSeasonOrder(): Promise<void> {
	await insertEpisodes(client(), [
		{ id: "e-2", stableKey: "e-2", seasonId: "season-1", episodeNumber: 2, title: "Second" },
		{ id: "e-3", stableKey: "e-3", seasonId: "season-1", episodeNumber: 3, title: "Third" },
	]);
	await setManualOrder(["e-3", "e-1", "e-2"]);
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

test("include=mediaFiles adds only the episode's media files and its preferred file", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(episodeRequest("?include=mediaFiles"));
	const body = (await response.json()) as EpisodeBody;

	expect(response.status).toBe(200);
	expect(body.mediaFiles?.map((file) => file.id)).toEqual(["mf-1"]);
	expect(body.preferredMediaFileId).toBe("mf-1");
	expect(body).not.toHaveProperty("state");
	expect(body).not.toHaveProperty("actions");
});

test("the preferred media file is the default file even when another version is newer", async () => {
	stubSignedInSession("user-1");
	await insertEpisodes(client(), { id: "e-pref", stableKey: "e-pref", seasonId: "season-1", episodeNumber: 2, title: "Pref" });
	await insertMediaFiles(client(), [
		{
			id: "mf-default",
			libraryId: "lib-tv",
			metadataId: "show-1",
			episodeId: "e-pref",
			filePath: "/tv/default.mkv",
			fileName: "default.mkv",
			isDefault: true,
			updatedAt: new Date("2026-01-01T00:00:00.000Z"),
		},
		{
			id: "mf-newer",
			libraryId: "lib-tv",
			metadataId: "show-1",
			episodeId: "e-pref",
			filePath: "/tv/newer.mkv",
			fileName: "newer.mkv",
			isDefault: false,
			updatedAt: new Date("2026-02-01T00:00:00.000Z"),
		},
	]);

	const response = await app.handle(episodeRequest("?include=mediaFiles", "e-pref"));
	const body = (await response.json()) as EpisodeBody;

	expect(response.status).toBe(200);
	expect(body.preferredMediaFileId).toBe("mf-default");
});

test("the preferred media file is the newest file when no version is marked default", async () => {
	stubSignedInSession("user-1");
	await insertEpisodes(client(), { id: "e-newest", stableKey: "e-newest", seasonId: "season-1", episodeNumber: 2, title: "Newest" });
	await insertMediaFiles(client(), [
		{
			id: "mf-old",
			libraryId: "lib-tv",
			metadataId: "show-1",
			episodeId: "e-newest",
			filePath: "/tv/old.mkv",
			fileName: "old.mkv",
			updatedAt: new Date("2026-01-01T00:00:00.000Z"),
		},
		{
			id: "mf-new",
			libraryId: "lib-tv",
			metadataId: "show-1",
			episodeId: "e-newest",
			filePath: "/tv/new.mkv",
			fileName: "new.mkv",
			updatedAt: new Date("2026-02-01T00:00:00.000Z"),
		},
	]);

	const response = await app.handle(episodeRequest("?include=mediaFiles", "e-newest"));
	const body = (await response.json()) as EpisodeBody;

	expect(response.status).toBe(200);
	expect(body.preferredMediaFileId).toBe("mf-new");
});

test("an episode with no playable file reports a null preferred media file", async () => {
	stubSignedInSession("user-1");
	await insertEpisodes(client(), { id: "e-empty", stableKey: "e-empty", seasonId: "season-1", episodeNumber: 2, title: "Empty" });

	const response = await app.handle(episodeRequest("?include=mediaFiles", "e-empty"));
	const body = (await response.json()) as EpisodeBody;

	expect(response.status).toBe(200);
	expect(body.mediaFiles).toEqual([]);
	expect(body.preferredMediaFileId).toBeNull();
});

test("the episode list carries each row's preferred media file with include=mediaFiles", async () => {
	stubSignedInSession("user-1");
	await insertEpisodes(client(), [
		{ id: "e-newest-list", stableKey: "e-newest-list", seasonId: "season-1", episodeNumber: 2, title: "Newest" },
		{ id: "e-empty-list", stableKey: "e-empty-list", seasonId: "season-1", episodeNumber: 3, title: "Empty" },
	]);
	await insertMediaFiles(client(), [
		{
			id: "mf-old-list",
			libraryId: "lib-tv",
			metadataId: "show-1",
			episodeId: "e-newest-list",
			filePath: "/tv/old-list.mkv",
			fileName: "old-list.mkv",
			updatedAt: new Date("2026-01-01T00:00:00.000Z"),
		},
		{
			id: "mf-new-list",
			libraryId: "lib-tv",
			metadataId: "show-1",
			episodeId: "e-newest-list",
			filePath: "/tv/new-list.mkv",
			fileName: "new-list.mkv",
			updatedAt: new Date("2026-02-01T00:00:00.000Z"),
		},
	]);

	const response = await app.handle(
		new Request("http://localhost/episodes?include=mediaFiles", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);
	const body = (await response.json()) as { data: EpisodeBody[] };

	expect(response.status).toBe(200);
	expect(body.data.find((row) => row.id === "e-1")?.preferredMediaFileId).toBe("mf-1");
	expect(body.data.find((row) => row.id === "e-newest-list")?.preferredMediaFileId).toBe("mf-new-list");
	expect(body.data.find((row) => row.id === "e-empty-list")?.preferredMediaFileId).toBeNull();
});

test("fields can select the preferred media file and resolve the episode's files for it", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(episodeRequest("?fields=id,preferredMediaFileId&include=mediaFiles"));
	const body = (await response.json()) as Record<string, unknown>;

	expect(response.status).toBe(200);
	expect(body).toEqual({ id: "e-1", preferredMediaFileId: "mf-1" });
});

test("fields can select media-file columns and the preferred media file together", async () => {
	stubSignedInSession("user-1");
	await insertEpisodes(client(), {
		id: "e-pref-fields",
		stableKey: "e-pref-fields",
		seasonId: "season-1",
		episodeNumber: 2,
		title: "Pref",
	});
	await insertMediaFiles(client(), [
		{
			id: "mf-pref-default",
			libraryId: "lib-tv",
			metadataId: "show-1",
			episodeId: "e-pref-fields",
			filePath: "/tv/default-fields.mkv",
			fileName: "default-fields.mkv",
			isDefault: true,
			updatedAt: new Date("2026-01-01T00:00:00.000Z"),
		},
		{
			id: "mf-pref-newer",
			libraryId: "lib-tv",
			metadataId: "show-1",
			episodeId: "e-pref-fields",
			filePath: "/tv/newer-fields.mkv",
			fileName: "newer-fields.mkv",
			updatedAt: new Date("2026-02-01T00:00:00.000Z"),
		},
	]);

	const response = await app.handle(episodeRequest("?fields=id,mediaFiles.id,preferredMediaFileId&include=mediaFiles", "e-pref-fields"));
	const body = (await response.json()) as Record<string, unknown>;

	expect(response.status).toBe(200);
	expect(body).toEqual({
		id: "e-pref-fields",
		mediaFiles: [{ id: "mf-pref-default" }, { id: "mf-pref-newer" }],
		preferredMediaFileId: "mf-pref-default",
	});
});

test("the core episode row omits the preferred media file until files are resolved", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(episodeRequest(""));
	const body = (await response.json()) as EpisodeBody;

	expect(response.status).toBe(200);
	expect(body).not.toHaveProperty("preferredMediaFileId");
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

test("include=state reports a completed episode as watched with no percent", async () => {
	stubSignedInSession("user-1");
	await insertPlaybackProgress(client(), { profileId: "profile-1", mediaFileId: "mf-1", position: 1000, duration: 1000, completed: true });

	const response = await app.handle(episodeRequest("?include=state"));
	const body = (await response.json()) as EpisodeBody;

	expect(response.status).toBe(200);
	expect(body.state).toEqual({ status: "watched", progressPercent: null });
});

test("include=state treats a position past the completion threshold as watched", async () => {
	stubSignedInSession("user-1");
	await insertPlaybackProgress(client(), { profileId: "profile-1", mediaFileId: "mf-1", position: 950, duration: 1000, completed: false });

	const response = await app.handle(episodeRequest("?include=state"));
	const body = (await response.json()) as EpisodeBody;

	expect(body.state).toEqual({ status: "watched", progressPercent: null });
});

test("include=state keeps an in-progress episode with a zero duration at a null percent", async () => {
	stubSignedInSession("user-1");
	await insertPlaybackProgress(client(), { profileId: "profile-1", mediaFileId: "mf-1", position: 500, duration: 0, completed: false });

	const response = await app.handle(episodeRequest("?include=state"));
	const body = (await response.json()) as EpisodeBody;

	expect(body.state).toEqual({ status: "in_progress", progressPercent: null });
});

test("include=state follows the newest progress row across an episode's files when it is in progress", async () => {
	stubSignedInSession("user-1");
	await insertMediaFiles(client(), {
		id: "mf-1b",
		libraryId: "lib-tv",
		metadataId: "show-1",
		episodeId: "e-1",
		filePath: "/tv/e1b.mkv",
		fileName: "e1b.mkv",
	});
	await insertPlaybackProgress(client(), [
		{
			profileId: "profile-1",
			mediaFileId: "mf-1",
			position: 1000,
			duration: 1000,
			completed: true,
			updatedAt: new Date("2026-01-01T00:00:00.000Z"),
		},
		{
			profileId: "profile-1",
			mediaFileId: "mf-1b",
			position: 250,
			duration: 1000,
			completed: false,
			updatedAt: new Date("2026-01-03T00:00:00.000Z"),
		},
	]);

	const response = await app.handle(episodeRequest("?include=state"));
	const body = (await response.json()) as EpisodeBody;

	expect(body.state).toEqual({ status: "in_progress", progressPercent: 25 });
});

test("include=state follows the newest progress row across an episode's files when it is completed", async () => {
	stubSignedInSession("user-1");
	await insertMediaFiles(client(), {
		id: "mf-1b",
		libraryId: "lib-tv",
		metadataId: "show-1",
		episodeId: "e-1",
		filePath: "/tv/e1b.mkv",
		fileName: "e1b.mkv",
	});
	await insertPlaybackProgress(client(), [
		{
			profileId: "profile-1",
			mediaFileId: "mf-1",
			position: 250,
			duration: 1000,
			completed: false,
			updatedAt: new Date("2026-01-01T00:00:00.000Z"),
		},
		{
			profileId: "profile-1",
			mediaFileId: "mf-1b",
			position: 1000,
			duration: 1000,
			completed: true,
			updatedAt: new Date("2026-01-03T00:00:00.000Z"),
		},
	]);

	const response = await app.handle(episodeRequest("?include=state"));
	const body = (await response.json()) as EpisodeBody;

	expect(body.state).toEqual({ status: "watched", progressPercent: null });
});

test("include=state breaks an exact progress-time tie by the earlier-created file", async () => {
	stubSignedInSession("user-1");
	await insertMediaFiles(client(), [
		{
			id: "mf-a",
			libraryId: "lib-tv",
			metadataId: "show-1",
			episodeId: "e-1",
			filePath: "/tv/a.mkv",
			fileName: "a.mkv",
			createdAt: new Date("2026-01-02T00:00:00.000Z"),
			updatedAt: new Date("2026-01-02T00:00:00.000Z"),
		},
		{
			id: "mf-b",
			libraryId: "lib-tv",
			metadataId: "show-1",
			episodeId: "e-1",
			filePath: "/tv/b.mkv",
			fileName: "b.mkv",
			createdAt: new Date("2026-01-01T00:00:00.000Z"),
			updatedAt: new Date("2026-01-01T00:00:00.000Z"),
		},
	]);
	await insertPlaybackProgress(client(), [
		{
			profileId: "profile-1",
			mediaFileId: "mf-a",
			position: 250,
			duration: 1000,
			completed: false,
			updatedAt: new Date("2026-01-02T00:00:00.000Z"),
		},
		{
			profileId: "profile-1",
			mediaFileId: "mf-b",
			position: 750,
			duration: 1000,
			completed: false,
			updatedAt: new Date("2026-01-02T00:00:00.000Z"),
		},
	]);

	const response = await app.handle(episodeRequest("?include=state"));
	const body = (await response.json()) as EpisodeBody;

	expect(body.state).toEqual({ status: "in_progress", progressPercent: 75 });
});

test("include=state reports a special's progress in season zero", async () => {
	stubSignedInSession("user-1");
	await insertSeasons(client(), { id: "season-0", stableKey: "season-0", metadataId: "show-1", seasonNumber: 0 });
	await insertEpisodes(client(), {
		id: "e-special",
		stableKey: "e-special",
		seasonId: "season-0",
		episodeType: "special",
		episodeNumber: 1,
		title: "Special",
	});
	await insertMediaFiles(client(), {
		id: "mf-special",
		libraryId: "lib-tv",
		metadataId: "show-1",
		episodeId: "e-special",
		filePath: "/tv/special.mkv",
		fileName: "special.mkv",
	});
	await insertPlaybackProgress(client(), {
		profileId: "profile-1",
		mediaFileId: "mf-special",
		position: 500,
		duration: 1000,
		completed: false,
	});

	const response = await app.handle(episodeRequest("?include=state", "e-special"));
	const body = (await response.json()) as EpisodeBody;

	expect(body.state).toEqual({ status: "in_progress", progressPercent: 50 });
});

test("include=state reports unwatched for an episode with no media file", async () => {
	stubSignedInSession("user-1");
	await insertEpisodes(client(), { id: "e-nofile", stableKey: "e-nofile", seasonId: "season-1", episodeNumber: 2, title: "NoFile" });

	const response = await app.handle(episodeRequest("?include=state", "e-nofile"));
	const body = (await response.json()) as EpisodeBody;

	expect(body.state).toEqual({ status: "unwatched", progressPercent: null });
});

test("include=state reads the kids profile's own progress", async () => {
	stubSignedInSession("user-1");
	await insertKidsPolicy();
	// The show sits inside the kids ceiling; the test pins which profile's progress row wins.
	await setShowRating("G");
	await insertPlaybackProgress(client(), [
		{
			profileId: "profile-kids",
			mediaFileId: "mf-1",
			position: 300,
			duration: 1000,
			completed: false,
			updatedAt: new Date("2026-01-02T00:00:00.000Z"),
		},
		{
			profileId: "profile-1",
			mediaFileId: "mf-1",
			position: 800,
			duration: 1000,
			completed: false,
			updatedAt: new Date("2026-01-03T00:00:00.000Z"),
		},
	]);

	const response = await app.handle(episodeRequest("?include=state", "e-1", "profile-kids"));
	const body = (await response.json()) as EpisodeBody;

	expect(response.status).toBe(200);
	expect(body.state).toEqual({ status: "in_progress", progressPercent: 30 });
});

test("include=state ignores progress on a file catalogued under another title", async () => {
	stubSignedInSession("user-1");
	await insertMetadata(client(), { id: "show-2", stableKey: "show-2", title: "Other", type: "tv_show", releaseDate: "2026-01-01" });
	await insertMediaFiles(client(), {
		id: "mf-other",
		libraryId: "lib-tv",
		metadataId: "show-2",
		episodeId: "e-1",
		filePath: "/tv/other.mkv",
		fileName: "other.mkv",
	});
	await insertPlaybackProgress(client(), {
		profileId: "profile-1",
		mediaFileId: "mf-other",
		position: 500,
		duration: 1000,
		completed: false,
	});

	const response = await app.handle(episodeRequest("?include=state"));
	const body = (await response.json()) as EpisodeBody;

	expect(body.state).toEqual({ status: "unwatched", progressPercent: null });
});

test("include=state reads unwatched for an episode under a movie title", async () => {
	stubSignedInSession("user-1");
	await insertMetadata(client(), { id: "movie-1", stableKey: "movie-1", title: "Movie", type: "movie", releaseDate: "2026-01-01" });
	await insertSeasons(client(), { id: "season-movie", stableKey: "season-movie", metadataId: "movie-1", seasonNumber: 1 });
	await insertEpisodes(client(), { id: "e-movie", stableKey: "e-movie", seasonId: "season-movie", episodeNumber: 1, title: "MovEp" });
	await insertMediaFiles(client(), {
		id: "mf-movie",
		libraryId: "lib-tv",
		metadataId: "movie-1",
		episodeId: "e-movie",
		filePath: "/tv/movie.mkv",
		fileName: "movie.mkv",
	});
	await insertPlaybackProgress(client(), {
		profileId: "profile-1",
		mediaFileId: "mf-movie",
		position: 500,
		duration: 1000,
		completed: false,
	});

	const response = await app.handle(episodeRequest("?include=state", "e-movie"));
	const body = (await response.json()) as EpisodeBody;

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

test("include=images adds the episode's thumbnail", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await client().insert(schema.images).values({ id: "img-ep", stableKey: "img-ep", localPath: "/img/ep.jpg", contentType: "image/jpeg" });
	await client().update(schema.episodes).set({ imageId: "img-ep" }).where(eq(schema.episodes.id, "e-1"));

	const response = await app.handle(episodeRequest("?include=images"));
	const body = (await response.json()) as { images?: Array<{ imageType: string; data: { id: string } | null }> };

	expect(response.status).toBe(200);
	expect(body.images?.map((entry) => [entry.imageType, entry.data?.id])).toEqual([["thumbnail", "img-ep"]]);
});

test("the episode list answers artwork and watch state with include, and prunes media files", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await client()
		.insert(schema.images)
		.values({ id: "img-list", stableKey: "img-list", localPath: "/img/list.jpg", contentType: "image/jpeg" });
	await client().update(schema.episodes).set({ imageId: "img-list" }).where(eq(schema.episodes.id, "e-1"));

	const response = await app.handle(
		new Request("http://localhost/episodes?include=images,state", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);
	const body = (await response.json()) as {
		data: Array<{
			id: string;
			images?: Array<{ imageType: string; data: { id: string } | null }>;
			state?: { status: string };
			mediaFiles?: unknown;
		}>;
	};

	expect(response.status).toBe(200);
	const row = body.data.find((item) => item.id === "e-1");
	expect(row?.images?.map((entry) => [entry.imageType, entry.data?.id])).toEqual([["thumbnail", "img-list"]]);
	expect(row?.state?.status).toBe("unwatched");
	expect(row).not.toHaveProperty("mediaFiles");
});

test("the episode list reads watch state per title in one page, including a movie title's episode", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertPlaybackProgress(client(), { profileId: "profile-1", mediaFileId: "mf-1", position: 500, duration: 1000, completed: false });
	await insertMetadata(client(), { id: "show-2", stableKey: "show-2", title: "Other", type: "tv_show", releaseDate: "2026-01-01" });
	await insertSeasons(client(), { id: "season-2", stableKey: "season-2", metadataId: "show-2", seasonNumber: 1 });
	await insertEpisodes(client(), { id: "e-2", stableKey: "e-2", seasonId: "season-2", episodeNumber: 1, title: "Second" });
	await insertMediaFiles(client(), {
		id: "mf-2",
		libraryId: "lib-tv",
		metadataId: "show-2",
		episodeId: "e-2",
		filePath: "/tv/e2.mkv",
		fileName: "e2.mkv",
	});
	await insertPlaybackProgress(client(), { profileId: "profile-1", mediaFileId: "mf-2", position: 1000, duration: 1000, completed: true });
	// A newer completed row on a file catalogued under show-2 for e-1 must not count toward e-1.
	await insertMediaFiles(client(), {
		id: "mf-cross",
		libraryId: "lib-tv",
		metadataId: "show-2",
		episodeId: "e-1",
		filePath: "/tv/cross.mkv",
		fileName: "cross.mkv",
	});
	await insertPlaybackProgress(client(), {
		profileId: "profile-1",
		mediaFileId: "mf-cross",
		position: 1000,
		duration: 1000,
		completed: true,
		updatedAt: new Date("2026-01-05T00:00:00.000Z"),
	});
	await insertMetadata(client(), { id: "movie-1", stableKey: "movie-1", title: "Movie", type: "movie", releaseDate: "2026-01-01" });
	await insertSeasons(client(), { id: "season-movie", stableKey: "season-movie", metadataId: "movie-1", seasonNumber: 1 });
	await insertEpisodes(client(), { id: "e-movie", stableKey: "e-movie", seasonId: "season-movie", episodeNumber: 1, title: "MovEp" });
	await insertMediaFiles(client(), {
		id: "mf-movie",
		libraryId: "lib-tv",
		metadataId: "movie-1",
		episodeId: "e-movie",
		filePath: "/tv/movie-ep.mkv",
		fileName: "movie-ep.mkv",
	});
	await insertPlaybackProgress(client(), {
		profileId: "profile-1",
		mediaFileId: "mf-movie",
		position: 500,
		duration: 1000,
		completed: false,
	});

	const response = await app.handle(
		new Request("http://localhost/episodes?include=state", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);
	const body = (await response.json()) as {
		data: Array<{ id: string; state?: { status: string; progressPercent: number | null } }>;
	};

	expect(response.status).toBe(200);
	expect(Object.fromEntries(body.data.map((row) => [row.id, row.state]))).toEqual({
		"e-1": { status: "in_progress", progressPercent: 50 },
		"e-2": { status: "watched", progressPercent: null },
		"e-movie": { status: "unwatched", progressPercent: null },
	});
});

test("the episode list breaks an exact progress-time tie by the earlier-created file", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertMediaFiles(client(), [
		{
			id: "mf-a",
			libraryId: "lib-tv",
			metadataId: "show-1",
			episodeId: "e-1",
			filePath: "/tv/a.mkv",
			fileName: "a.mkv",
			createdAt: new Date("2026-01-02T00:00:00.000Z"),
			updatedAt: new Date("2026-01-02T00:00:00.000Z"),
		},
		{
			id: "mf-b",
			libraryId: "lib-tv",
			metadataId: "show-1",
			episodeId: "e-1",
			filePath: "/tv/b.mkv",
			fileName: "b.mkv",
			createdAt: new Date("2026-01-01T00:00:00.000Z"),
			updatedAt: new Date("2026-01-01T00:00:00.000Z"),
		},
	]);
	await insertPlaybackProgress(client(), [
		{
			profileId: "profile-1",
			mediaFileId: "mf-a",
			position: 250,
			duration: 1000,
			completed: false,
			updatedAt: new Date("2026-01-02T00:00:00.000Z"),
		},
		{
			profileId: "profile-1",
			mediaFileId: "mf-b",
			position: 750,
			duration: 1000,
			completed: false,
			updatedAt: new Date("2026-01-02T00:00:00.000Z"),
		},
	]);

	const response = await app.handle(
		new Request("http://localhost/episodes?include=state", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);
	const body = (await response.json()) as {
		data: Array<{ id: string; state?: { status: string; progressPercent: number | null } }>;
	};
	const row = body.data.find((item) => item.id === "e-1");

	expect(response.status).toBe(200);
	expect(row?.state).toEqual({ status: "in_progress", progressPercent: 75 });
});

test("fields naming media files without the include prunes them from the detail answer", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(episodeRequest("?fields=id,mediaFiles.id"));
	const body = (await response.json()) as Record<string, unknown>;

	expect(response.status).toBe(200);
	expect(body).toEqual({ id: "e-1" });
});

test("fields naming media files with include=mediaFiles answers the projected files", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(episodeRequest("?fields=id,mediaFiles.id&include=mediaFiles"));
	const body = (await response.json()) as Record<string, unknown>;

	expect(response.status).toBe(200);
	expect(body).toEqual({ id: "e-1", mediaFiles: [{ id: "mf-1" }] });
});

test("actions answers unavailable for an episode whose named files are all disabled", async () => {
	stubSignedInSession("user-1");
	await insertEpisodes(client(), { id: "e-disabled", stableKey: "e-disabled", seasonId: "season-1", episodeNumber: 2, title: "Off" });
	await insertMediaFiles(client(), {
		id: "mf-off",
		libraryId: "lib-tv",
		metadataId: "show-1",
		episodeId: "e-disabled",
		filePath: "/tv/off.mkv",
		fileName: "off.mkv",
		isEnabled: false,
	});

	const response = await app.handle(episodeRequest("?fields=id,mediaFiles.isEnabled&include=actions", "e-disabled"));
	const body = (await response.json()) as EpisodeBody;

	expect(response.status).toBe(200);
	expect(body.actions?.play).toEqual({ allowed: false, code: "play.unavailable" });
	expect(body).not.toHaveProperty("mediaFiles");
});

test("the episode list without an include answers rows without media files", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(
		new Request("http://localhost/episodes", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);
	const body = (await response.json()) as { data: EpisodeBody[] };
	const row = body.data.find((item) => item.id === "e-1");

	expect(response.status).toBe(200);
	expect(row?.title).toBe("Pilot");
	expect(row).not.toHaveProperty("mediaFiles");
});

test("the episode list answers the page after its cursor without media files", async () => {
	stubSignedInSession("user-1");
	await insertEpisodes(client(), { id: "e-2", stableKey: "e-2", seasonId: "season-1", episodeNumber: 2, title: "Second" });

	// The season filter keeps this page's COUNT signature its own: the shared
	// count cache would otherwise answer the previous test's total.
	const first = await app.handle(
		new Request("http://localhost/episodes?seasonId=season-1&limit=1", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);
	const firstBody = (await first.json()) as { data: Array<{ id: string }>; nextCursor?: string };

	expect(first.status).toBe(200);
	expect(firstBody.data.map((row) => row.id)).toEqual(["e-1"]);
	expect(firstBody.nextCursor).toBe("eyJ2IjoxLCJpZCI6ImUtMSJ9");

	const second = await app.handle(
		new Request("http://localhost/episodes?seasonId=season-1&limit=1&cursor=eyJ2IjoxLCJpZCI6ImUtMSJ9", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);
	const secondBody = (await second.json()) as { data: EpisodeBody[]; hasMore: boolean };

	expect(second.status).toBe(200);
	expect(secondBody.data.map((row) => row.id)).toEqual(["e-2"]);
	expect(secondBody.hasMore).toBe(false);
	expect(secondBody.data[0]).not.toHaveProperty("mediaFiles");
});

test("the episode list for a season without episodes answers an empty page", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(
		new Request("http://localhost/episodes?seasonId=season-missing", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);
	const body = (await response.json()) as { data: unknown[]; total: number };

	expect(response.status).toBe(200);
	expect(body.data).toEqual([]);
	expect(body.total).toBe(0);
});

test("the episode list for a season follows the profile's manual episode order", async () => {
	stubSignedInSession("user-1");
	await seedManualSeasonOrder();

	const response = await app.handle(episodeListRequest("seasonId=season-1&fields=id"));
	const body = (await response.json()) as EpisodePageBody;

	expect(response.status).toBe(200);
	expect(body.data).toEqual([{ id: "e-3" }, { id: "e-1" }, { id: "e-2" }]);
	expect(body.total).toBe(3);
});

test("the episode list for a title follows the profile's absolute episode order", async () => {
	stubSignedInSession("user-1");
	await insertSeasons(client(), { id: "season-2", stableKey: "season-2", metadataId: "show-1", seasonNumber: 2 });
	await insertEpisodes(client(), [
		{ id: "e-2", stableKey: "e-2", seasonId: "season-1", episodeNumber: 2, absoluteNumber: 2, title: "Second" },
		{ id: "e-3", stableKey: "e-3", seasonId: "season-2", episodeNumber: 1, absoluteNumber: 1, title: "Return" },
	]);
	await profilePreferencesRepository.setSeriesEpisodeOrder({
		profileId: "profile-1",
		metadataId: "show-1",
		ordering: { mode: "absolute", episodeIds: [] },
	});

	const response = await app.handle(episodeListRequest("metadataId=show-1&fields=id"));
	const body = (await response.json()) as EpisodePageBody;

	expect(response.status).toBe(200);
	expect(body.data).toEqual([{ id: "e-3" }, { id: "e-2" }, { id: "e-1" }]);
	expect(body.total).toBe(3);
});

test("the episode list includes specials under the default specials policy", async () => {
	stubSignedInSession("user-1");
	await insertEpisodes(client(), {
		id: "e-special",
		stableKey: "e-special",
		seasonId: "season-1",
		episodeNumber: 2,
		episodeType: "special",
		title: "Holiday",
	});

	const response = await app.handle(episodeListRequest("seasonId=season-1&fields=id"));
	const body = (await response.json()) as EpisodePageBody;

	expect(response.status).toBe(200);
	expect(body.data).toEqual([{ id: "e-1" }, { id: "e-special" }]);
});

test("the episode list hides special episodes under the hidden specials policy", async () => {
	stubSignedInSession("user-1");
	await insertEpisodes(client(), [
		{ id: "e-special", stableKey: "e-special", seasonId: "season-1", episodeNumber: 2, episodeType: "special", title: "Holiday" },
		{ id: "e-2", stableKey: "e-2", seasonId: "season-1", episodeNumber: 3, title: "Second" },
	]);
	await profilePreferencesRepository.setSeriesSpecialsPolicy({ profileId: "profile-1", metadataId: "show-1", policy: "hidden" });

	const response = await app.handle(episodeListRequest("seasonId=season-1&fields=id"));
	const body = (await response.json()) as EpisodePageBody;

	expect(response.status).toBe(200);
	expect(body.data).toEqual([{ id: "e-1" }, { id: "e-2" }]);
	expect(body.total).toBe(2);
});

test("the episode list places specials in season zero order under the seasonZero policy", async () => {
	stubSignedInSession("user-1");
	await insertEpisodes(client(), [
		{ id: "e-special", stableKey: "e-special", seasonId: "season-1", episodeNumber: 99, episodeType: "special", title: "Holiday" },
		{ id: "e-2", stableKey: "e-2", seasonId: "season-1", episodeNumber: 2, title: "Second" },
	]);
	await profilePreferencesRepository.setSeriesSpecialsPolicy({ profileId: "profile-1", metadataId: "show-1", policy: "seasonZero" });

	const response = await app.handle(episodeListRequest("seasonId=season-1&fields=id"));
	const body = (await response.json()) as EpisodePageBody;

	expect(response.status).toBe(200);
	expect(body.data).toEqual([{ id: "e-special" }, { id: "e-1" }, { id: "e-2" }]);
});

test("a manual episode order paginates in that order with totals across offset pages", async () => {
	stubSignedInSession("user-1");
	await insertEpisodes(
		client(),
		Array.from({ length: 4 }, (_, index) => ({
			id: `e-${index + 2}`,
			stableKey: `e-${index + 2}`,
			seasonId: "season-1",
			episodeNumber: index + 2,
			title: `Episode ${index + 2}`,
		})),
	);
	await setManualOrder(["e-5", "e-4", "e-3", "e-2", "e-1"]);

	const first = await app.handle(episodeListRequest("seasonId=season-1&limit=2&page=1&fields=id"));
	const firstBody = (await first.json()) as EpisodePageBody;
	const second = await app.handle(episodeListRequest("seasonId=season-1&limit=2&page=2&fields=id"));
	const secondBody = (await second.json()) as EpisodePageBody;

	expect(first.status).toBe(200);
	expect(firstBody.data).toEqual([{ id: "e-5" }, { id: "e-4" }]);
	expect(firstBody.total).toBe(5);
	expect(firstBody.totalPages).toBe(3);
	expect(firstBody.hasMore).toBe(true);
	expect(firstBody.nextCursor).toBe("eyJ2IjoxLCJpZCI6ImUtNCJ9");
	expect(second.status).toBe(200);
	expect(secondBody.data).toEqual([{ id: "e-3" }, { id: "e-2" }]);
	expect(secondBody.total).toBe(5);
	expect(secondBody.hasMore).toBe(true);
});

test("a manual episode order cursor page continues in that order and restores the projected id", async () => {
	stubSignedInSession("user-1");
	await seedManualSeasonOrder();

	const response = await app.handle(episodeListRequest("seasonId=season-1&limit=1&cursor=eyJ2IjoxLCJpZCI6ImUtMyJ9&fields=title"));
	const body = (await response.json()) as EpisodePageBody;

	expect(response.status).toBe(200);
	expect(body.data).toEqual([{ id: "e-1", title: "Pilot" }]);
	expect(body.total).toBe(3);
	expect(body.hasMore).toBe(true);
	expect(body.nextCursor).toBe("eyJ2IjoxLCJpZCI6ImUtMSJ9");
});

test("a profile-less episode list keeps aired order including specials", async () => {
	stubSignedInSession("user-1");
	await insertEpisodes(client(), [
		{ id: "e-2", stableKey: "e-2", seasonId: "season-1", episodeNumber: 2, title: "Second" },
		{ id: "e-special", stableKey: "e-special", seasonId: "season-1", episodeNumber: 3, episodeType: "special", title: "Holiday" },
	]);

	const response = await app.handle(episodeListRequest("seasonId=season-1&fields=id", undefined));
	const body = (await response.json()) as EpisodePageBody;

	expect(response.status).toBe(200);
	expect(body.data).toEqual([{ id: "e-1" }, { id: "e-2" }, { id: "e-special" }]);
	expect(body.total).toBe(3);
});

test("an episode of a title above the profile ceiling is refused exactly like a missing episode", async () => {
	stubSignedInSession("user-1");
	await insertKidsPolicy();
	await setShowRating("R");

	const hidden = await app.handle(episodeRequest("?include=mediaFiles,state", "e-1", "profile-kids"));
	const missing = await app.handle(episodeRequest("", "e-missing", "profile-kids"));

	expect(hidden.status).toBe(404);
	expect(missing.status).toBe(404);
	expect(await hidden.json()).toMatchObject({
		code: "entity.not_found",
		params: { entityType: "Episode", entityId: "e-1" },
	});
	expect(await missing.json()).toMatchObject({
		code: "entity.not_found",
		params: { entityType: "Episode", entityId: "e-missing" },
	});
});

test("the unscoped episode list drops episodes of titles above the profile ceiling", async () => {
	stubSignedInSession("user-1");
	await insertKidsPolicy();
	await setShowRating("R");

	const response = await app.handle(episodeListRequest("fields=id", "profile-kids"));
	const body = (await response.json()) as EpisodePageBody;

	expect(response.status).toBe(200);
	expect(body.data).toEqual([]);
	expect(body.total).toBe(0);
});

test("the series-scoped episode list drops episodes of a title above the profile ceiling", async () => {
	stubSignedInSession("user-1");
	await insertKidsPolicy();
	await setShowRating("R");

	const byMetadata = await app.handle(episodeListRequest("metadataId=show-1&fields=id", "profile-kids"));
	const bySeason = await app.handle(episodeListRequest("seasonId=season-1&fields=id", "profile-kids"));
	const byMetadataExplicitSort = await app.handle(episodeListRequest("metadataId=show-1&sortBy=title&fields=id", "profile-kids"));

	expect(byMetadata.status).toBe(200);
	expect(byMetadataExplicitSort.status).toBe(200);
	expect(bySeason.status).toBe(200);
	expect(((await byMetadata.json()) as EpisodePageBody).data).toEqual([]);
	expect(((await bySeason.json()) as EpisodePageBody).data).toEqual([]);
	expect(((await byMetadataExplicitSort.json()) as EpisodePageBody).data).toEqual([]);
});

test("a restricted profile's episode list keeps only the titles inside its ceiling", async () => {
	stubSignedInSession("user-1");
	await insertKidsPolicy();
	await setShowRating("R");
	await insertMetadata(client(), {
		id: "show-allowed",
		stableKey: "show-allowed",
		title: "Allowed",
		type: "tv_show",
		releaseDate: "2026-01-01",
		contentRating: "G",
	});
	await insertSeasons(client(), { id: "season-allowed", stableKey: "season-allowed", metadataId: "show-allowed", seasonNumber: 1 });
	await insertEpisodes(client(), {
		id: "e-allowed",
		stableKey: "e-allowed",
		seasonId: "season-allowed",
		episodeNumber: 1,
		title: "Allowed One",
	});

	const response = await app.handle(episodeListRequest("fields=id", "profile-kids"));
	const body = (await response.json()) as EpisodePageBody;

	expect(response.status).toBe(200);
	expect(body.data).toEqual([{ id: "e-allowed" }]);
	expect(body.total).toBe(1);
});

test("a restricted profile reads an episode inside its ceiling with its media files", async () => {
	stubSignedInSession("user-1");
	await insertKidsPolicy();
	await setShowRating("G");

	const response = await app.handle(episodeRequest("?include=mediaFiles", "e-1", "profile-kids"));
	const body = (await response.json()) as EpisodeBody;

	expect(response.status).toBe(200);
	expect(body.id).toBe("e-1");
	expect(body.mediaFiles?.map((file) => file.id)).toEqual(["mf-1"]);
});

test("include=images reads the episode row once, reusing the row the detail read returned", async () => {
	stubSignedInSession("user-1");
	await client().insert(schema.images).values({ id: "img-ep", stableKey: "img-ep", localPath: "/img/ep.jpg", contentType: "image/jpeg" });
	await client().update(schema.episodes).set({ imageId: "img-ep" }).where(eq(schema.episodes.id, "e-1"));

	const { statements } = await countStatements(sqlite(), () => app.handle(episodeRequest("?include=images")));

	expect(episodeStatements(statements)).toHaveLength(1);
});

test("include=images still answers the thumbnail when fields dropped imageId from the row", async () => {
	stubSignedInSession("user-1");
	await client().insert(schema.images).values({ id: "img-ep", stableKey: "img-ep", localPath: "/img/ep.jpg", contentType: "image/jpeg" });
	await client().update(schema.episodes).set({ imageId: "img-ep" }).where(eq(schema.episodes.id, "e-1"));

	const response = await app.handle(episodeRequest("?fields=id&include=images"));
	const body = (await response.json()) as { images?: Array<{ imageType: string; data: { id: string } | null }> };

	expect(response.status).toBe(200);
	expect(body.images?.map((entry) => [entry.imageType, entry.data?.id])).toEqual([["thumbnail", "img-ep"]]);
});
