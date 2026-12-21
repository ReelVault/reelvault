import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { clearPolicyState, UP_TO_PG } from "../../../../../tests/helpers/kids-policy.fixture";
import {
	insertEpisodes,
	insertGenres,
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
import { genreRoutes } from "./genres.routes";
import { seasonsRoutes } from "./seasons.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(seasonsRoutes).use(genreRoutes);
const { client, sqlite } = useTestDatabase();

/** Statements that read the season row itself, whatever the surrounding auth/profile reads did. */
function seasonStatements(statements: string[]): string[] {
	return statements.filter((statement) => statement.includes('"seasons"'));
}

/** Statements whose FROM is the seasons table itself (not an episodes read that joins it). */
function seasonRowReads(statements: string[]): string[] {
	return statements.filter((statement) => statement.includes('from "seasons"'));
}

afterAll(() => clearRateLimitBuckets());
afterEach(clearPolicyState);

beforeEach(async () => {
	clearRateLimitBuckets();
	await insertUsers(client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Ann" });
	await insertMetadata(client(), {
		id: "show-1",
		stableKey: "show-1",
		title: "Show",
		type: "tv_show",
		releaseDate: "2026-01-01",
		contentRating: "R",
	});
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

function seasonRequest(seasonId = "season-1", query = "", profileId = "profile-1"): Request {
	return new Request(`http://localhost/seasons/${seasonId}${query}`, {
		headers: { authorization: "Bearer test", "x-profile-id": profileId },
	});
}

/** A media file of show-1 for each episode, with the profile's progress row on it: finished for `completed`, barely started for the rest. */
async function seedEpisodeProgress(profileId: string, completed: readonly string[], inProgress: readonly string[]): Promise<void> {
	const [library] = await insertLibraries(client(), { name: "Shows", type: "tv_shows" });
	if (!library) throw new Error("Expected the library insert to return a row");

	for (const episodeId of [...completed, ...inProgress]) {
		const [file] = await insertMediaFiles(client(), {
			libraryId: library.id,
			metadataId: "show-1",
			episodeId,
			filePath: `/tv/show-1/${episodeId}.mkv`,
			fileName: `${episodeId}.mkv`,
			duration: 1000,
		});
		if (!file) throw new Error("Expected the media file insert to return a row");

		const done = completed.includes(episodeId);
		await insertPlaybackProgress(client(), {
			profileId,
			mediaFileId: file.id,
			position: done ? 1000 : 100,
			duration: 1000,
			completed: done,
		});
	}
}

interface SeasonBody {
	id: string;
	metadataId: string;
	seasonNumber: number;
	episodes?: { data: Array<{ id: string }>; hasMore: boolean };
	images?: Array<{ imageType: string; data: { id: string } | null }>;
	progress?: { watchedCount: number; totalCount: number; percent: number | null };
}

test("a season answers exactly its core row without episodes, images or progress", async () => {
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

test("include=episodes follows the profile's manual episode order", async () => {
	stubSignedInSession("user-1");
	await insertEpisodes(client(), [
		{ id: "e-s2-1", stableKey: "e-s2-1", seasonId: "season-2", episodeNumber: 1, title: "One" },
		{ id: "e-s2-2", stableKey: "e-s2-2", seasonId: "season-2", episodeNumber: 2, title: "Two" },
		{ id: "e-s2-3", stableKey: "e-s2-3", seasonId: "season-2", episodeNumber: 3, title: "Three" },
	]);
	await profilePreferencesRepository.setSeriesEpisodeOrder({
		profileId: "profile-1",
		metadataId: "show-1",
		ordering: { mode: "manual", episodeIds: ["e-s2-3", "e-s2-1", "e-s2-2"] },
	});

	const response = await app.handle(seasonRequest("season-2", "?include=episodes"));
	const body = (await response.json()) as SeasonBody;

	expect(response.status).toBe(200);
	expect(body.episodes?.data.map((episode) => episode.id)).toEqual(["e-s2-3", "e-s2-1", "e-s2-2"]);
	expect(body.episodes?.hasMore).toBe(false);
});

test("include=episodes includes specials under the default specials policy", async () => {
	stubSignedInSession("user-1");
	await insertEpisodes(client(), [
		{ id: "e-s2-special", stableKey: "e-s2-special", seasonId: "season-2", episodeNumber: 1, episodeType: "special", title: "Special" },
	]);

	const response = await app.handle(seasonRequest("season-2", "?include=episodes"));
	const body = (await response.json()) as SeasonBody;

	expect(response.status).toBe(200);
	expect(body.episodes?.data.map((episode) => episode.id)).toEqual(["e-s2-special"]);
});

test("include=episodes hides special episodes under the hidden specials policy", async () => {
	stubSignedInSession("user-1");
	await insertEpisodes(client(), [
		{ id: "e-s2-1", stableKey: "e-s2-1", seasonId: "season-2", episodeNumber: 1, title: "One" },
		{ id: "e-s2-special", stableKey: "e-s2-special", seasonId: "season-2", episodeNumber: 2, episodeType: "special", title: "Special" },
	]);
	await profilePreferencesRepository.setSeriesSpecialsPolicy({ profileId: "profile-1", metadataId: "show-1", policy: "hidden" });

	const response = await app.handle(seasonRequest("season-2", "?include=episodes"));
	const body = (await response.json()) as SeasonBody;

	expect(response.status).toBe(200);
	expect(body.episodes?.data.map((episode) => episode.id)).toEqual(["e-s2-1"]);
	expect(body.episodes?.hasMore).toBe(false);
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

test("include=progress counts the watched playable episodes of the season", async () => {
	stubSignedInSession("user-1");
	await insertEpisodes(client(), {
		id: "e-special",
		stableKey: "e-special",
		seasonId: "season-1",
		episodeNumber: 99,
		episodeType: "special",
	});
	await seedEpisodeProgress("profile-1", ["e-1", "e-2", "e-special"], ["e-3"]);

	const response = await app.handle(seasonRequest("season-1", "?include=progress"));
	const body = (await response.json()) as SeasonBody;

	expect(response.status).toBe(200);
	expect(body.progress).toEqual({ watchedCount: 2, totalCount: 3, percent: 67 });
});

test("include=progress answers a null percent for a season with no episodes", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(seasonRequest("season-2", "?include=progress"));
	const body = (await response.json()) as SeasonBody;

	expect(response.status).toBe(200);
	expect(body.progress).toEqual({ watchedCount: 0, totalCount: 0, percent: null });
});

test("the list adds each season's progress only when include=progress is asked for", async () => {
	stubSignedInSession("user-1");
	await seedEpisodeProgress("profile-1", ["e-1"], ["e-2"]);

	const withProgress = await app.handle(
		new Request("http://localhost/seasons?include=progress", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);
	const page = (await withProgress.json()) as { data: SeasonBody[] };
	const byId = new Map(page.data.map((row) => [row.id, row]));

	expect(withProgress.status).toBe(200);
	expect(byId.get("season-1")?.progress).toEqual({ watchedCount: 1, totalCount: 2, percent: 50 });
	expect(byId.get("season-2")?.progress).toEqual({ watchedCount: 0, totalCount: 0, percent: null });

	const withoutProgress = await app.handle(
		new Request("http://localhost/seasons", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);
	const plainPage = (await withoutProgress.json()) as { data: SeasonBody[] };

	expect(withoutProgress.status).toBe(200);
	expect(plainPage.data.find((row) => row.id === "season-1")).not.toHaveProperty("progress");
});

test("a restricted profile cannot read a season above its rating ceiling even with include=progress", async () => {
	stubSignedInSession("user-1");
	await insertProfilePolicies(client(), {
		id: "policy-kids",
		name: "Kids",
		rules: { "content.restrictRatings": true, "content.allowedRatings": UP_TO_PG, "content.includeUnrated": false },
	});
	await insertProfiles(client(), { id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });
	await seedEpisodeProgress("profile-kids", ["e-1", "e-2"], []);

	const response = await app.handle(seasonRequest("season-1", "?include=progress", "profile-kids"));

	expect(response.status).toBe(404);
	expect(await response.json()).toMatchObject({
		code: "entity.not_found",
		params: { entityType: "Season", entityId: "season-1" },
	});
});

test("a season of a title above the profile ceiling is refused exactly like a missing season", async () => {
	stubSignedInSession("user-1");
	await insertProfilePolicies(client(), {
		id: "policy-kids",
		name: "Kids",
		rules: { "content.restrictRatings": true, "content.allowedRatings": UP_TO_PG, "content.includeUnrated": false },
	});
	await insertProfiles(client(), { id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });

	const hidden = await app.handle(seasonRequest("season-1", "?include=episodes", "profile-kids"));
	const missing = await app.handle(seasonRequest("season-missing", "?include=episodes", "profile-kids"));

	expect(hidden.status).toBe(404);
	expect(missing.status).toBe(404);
	expect(await hidden.json()).toMatchObject({
		code: "entity.not_found",
		params: { entityType: "Season", entityId: "season-1" },
	});
	expect(await missing.json()).toMatchObject({
		code: "entity.not_found",
		params: { entityType: "Season", entityId: "season-missing" },
	});
});

test("the season list filters out seasons of titles above the profile ceiling", async () => {
	stubSignedInSession("user-1");
	await insertProfilePolicies(client(), {
		id: "policy-kids",
		name: "Kids",
		rules: { "content.restrictRatings": true, "content.allowedRatings": UP_TO_PG, "content.includeUnrated": false },
	});
	await insertProfiles(client(), { id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });
	await insertMetadata(client(), {
		id: "show-allowed",
		stableKey: "show-allowed",
		title: "Allowed",
		type: "tv_show",
		releaseDate: "2026-01-01",
		contentRating: "G",
	});
	await insertSeasons(client(), { id: "season-allowed", stableKey: "season-allowed", metadataId: "show-allowed", seasonNumber: 1 });

	const response = await app.handle(
		new Request("http://localhost/seasons", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-kids" },
		}),
	);
	const body = (await response.json()) as { data: SeasonBody[]; total: number };

	expect(response.status).toBe(200);
	expect(body.data.map((season) => season.id)).toEqual(["season-allowed"]);
	expect(body.total).toBe(1);
});

test("a restricted profile reads a season inside its ceiling with its episodes", async () => {
	stubSignedInSession("user-1");
	await insertProfilePolicies(client(), {
		id: "policy-kids",
		name: "Kids",
		rules: { "content.restrictRatings": true, "content.allowedRatings": UP_TO_PG, "content.includeUnrated": false },
	});
	await insertProfiles(client(), { id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });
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

	const response = await app.handle(seasonRequest("season-allowed", "?include=episodes", "profile-kids"));
	const body = (await response.json()) as SeasonBody;

	expect(response.status).toBe(200);
	expect(body.episodes?.data.map((episode) => episode.id)).toEqual(["e-allowed"]);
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

test("include=progress does not re-read the season row the detail read already returned", async () => {
	stubSignedInSession("user-1");

	const { statements } = await countStatements(sqlite(), () => app.handle(seasonRequest("season-1", "?include=progress")));

	expect(seasonRowReads(statements)).toHaveLength(1);
});

test("the list progress include does not re-read the season rows of the page", async () => {
	stubSignedInSession("user-1");
	const listRequest = (query = "") =>
		new Request(`http://localhost/seasons${query}`, { headers: { authorization: "Bearer test", "x-profile-id": "profile-1" } });
	// Warm the page-count cache, so only the page read itself can appear in the log.
	await app.handle(listRequest());

	const { statements } = await countStatements(sqlite(), () => app.handle(listRequest("?include=progress")));

	expect(seasonRowReads(statements)).toHaveLength(1);
});

test("include=progress still counts when fields dropped metadataId from the row", async () => {
	stubSignedInSession("user-1");
	await seedEpisodeProgress("profile-1", ["e-1"], ["e-2"]);

	const response = await app.handle(seasonRequest("season-1", "?fields=id&include=progress"));
	const body = (await response.json()) as SeasonBody;

	expect(response.status).toBe(200);
	expect(body.progress).toEqual({ watchedCount: 1, totalCount: 2, percent: 50 });
});

test("include=images reads the season row once, reusing the row the detail read returned", async () => {
	stubSignedInSession("user-1");

	const { statements } = await countStatements(sqlite(), () => app.handle(seasonRequest("season-1", "?include=images")));

	expect(seasonStatements(statements)).toHaveLength(1);
});

test("include=images still answers the poster when fields dropped imageId from the row", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(seasonRequest("season-1", "?fields=id&include=images"));
	const body = (await response.json()) as SeasonBody;

	expect(response.status).toBe(200);
	expect(body.images?.[0]?.data?.id).toBe("img-1");
});
