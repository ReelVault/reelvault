import { afterEach, expect, spyOn, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { clearCountCache } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";
import { providerService } from "@/plugins/capabilities/provider.service";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";

import { insertSeriesEpisode } from "../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../tests/helpers/method-stub.helper";
import {
	insertEpisodes,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertProfilePolicies,
	insertProfiles,
	insertSeasons,
	insertUsers,
	selectEpisodes,
	selectMediaFiles,
} from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { episodesService } from "./episodes.service";

const db = useTestDatabase();
const stubs: MethodStub[] = [];

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

test("refreshes an episode in its library's language, so a Polish title stays Polish", async () => {
	const { episodeId } = await insertSeriesEpisode(db.client(), "pl");
	stubs.push(
		stubMethod(providerService, "fetchEpisodeFromLinks", (_links: unknown, _season: number, _episode: number, language?: string) =>
			Promise.resolve([
				{ provider: "tmdb", metadata: { episodeNumber: 1, name: language === "pl" ? "Pilot (polski)" : "Pilot (English)" } },
			]),
		),
	);

	const refreshed = await episodesService.refresh(episodeId);
	const mediaFile = (await selectMediaFiles(db.client())).find((row) => row.episodeId === episodeId);
	if (!mediaFile) throw new Error("Expected the episode's media file");

	expect((await selectEpisodes(db.client())).find((row) => row.id === episodeId)).toMatchObject({ title: "Pilot (polski)" });
	expect(refreshed.preferredMediaFileId).toBe(mediaFile.id);
	expect(refreshed.mediaFiles.map((file) => file.id)).toEqual([mediaFile.id]);
});

/** One show whose single episode carries one enabled media file. */
async function seedEpisodeWithFile(contentRating?: string): Promise<void> {
	const client = db.client();
	await insertLibraries(client, { id: "lib-tv", name: "TV", type: "tv_shows" });
	await insertMetadata(client, {
		id: "show-1",
		stableKey: "show-1",
		title: "Show",
		type: "tv_show",
		releaseDate: "2026-01-01",
		...(contentRating === undefined ? {} : { contentRating }),
	});
	await insertSeasons(client, { id: "season-1", stableKey: "season-1", metadataId: "show-1", seasonNumber: 1 });
	await insertEpisodes(client, { id: "e-1", stableKey: "e-1", seasonId: "season-1", episodeNumber: 1, title: "Pilot" });
	await insertMediaFiles(client, {
		id: "mf-1",
		libraryId: "lib-tv",
		metadataId: "show-1",
		episodeId: "e-1",
		filePath: "/tv/e1.mkv",
		fileName: "e1.mkv",
	});
}

/** Runs one read against a fresh statement log (the page COUNT cache cleared so the count itself runs). */
async function countStatements<T>(run: () => Promise<T>): Promise<{ result: T; statements: string[] }> {
	clearCountCache();
	const sqlite = db.sqlite();
	const query = sqlite.query.bind(sqlite);
	const statements: string[] = [];
	const spy = spyOn(sqlite, "query").mockImplementation((sql: string) => {
		statements.push(sql);

		return query(sql);
	});
	try {
		return { result: await run(), statements };
	} finally {
		spy.mockRestore();
	}
}

function mediaFileStatements(statements: string[]): string[] {
	return statements.filter((statement) => statement.includes("media_files"));
}

test("a list read for the route's empty include set answers rows without media files", async () => {
	await seedEpisodeWithFile();

	const { result: page, statements } = await countStatements(() => episodesService.getAll({ limit: 10 }, new Set()));

	const row = page.data.find((item) => item.id === "e-1");
	expect(row?.title).toBe("Pilot");
	expect(row).not.toHaveProperty("mediaFiles");
	expect(mediaFileStatements(statements)).toHaveLength(0);
	expect(statements).toHaveLength(2);
});

test("a list read with mediaFiles included loads the episode's media files", async () => {
	await seedEpisodeWithFile();

	const { result: page, statements } = await countStatements(() => episodesService.getAll({ limit: 10 }, new Set(["mediaFiles"])));

	const row = page.data.find((item) => item.id === "e-1");
	expect(row?.mediaFiles?.map((file) => file.id)).toEqual(["mf-1"]);
	expect(mediaFileStatements(statements)).toHaveLength(1);
	expect(statements).toHaveLength(3);
});

test("a list read with actions included loads the media files the actions read", async () => {
	await seedEpisodeWithFile();

	const { result: page, statements } = await countStatements(() => episodesService.getAll({ limit: 10 }, new Set(["actions"])));

	const row = page.data.find((item) => item.id === "e-1");
	expect(row?.mediaFiles?.map((file) => file.id)).toEqual(["mf-1"]);
	expect(mediaFileStatements(statements)).toHaveLength(1);
});

test("an internal list read without an include set keeps the default media files", async () => {
	await seedEpisodeWithFile();

	const { result: page, statements } = await countStatements(() => episodesService.getAll({ limit: 10 }));

	const row = page.data.find((item) => item.id === "e-1");
	expect(row?.mediaFiles?.map((file) => file.id)).toEqual(["mf-1"]);
	expect(row?.preferredMediaFileId).toBe("mf-1");
	expect(mediaFileStatements(statements)).toHaveLength(1);
});

test("a list read naming the preferred media file loads its files even without the include", async () => {
	await seedEpisodeWithFile();

	const { result: page, statements } = await countStatements(() =>
		episodesService.getAll({ limit: 10, fields: "id,preferredMediaFileId" }, new Set()),
	);

	expect(page.data).toEqual([{ id: "e-1", preferredMediaFileId: "mf-1" }]);
	expect(mediaFileStatements(statements)).toHaveLength(1);
});

test("a list read naming media files in fields loads them without the include", async () => {
	await seedEpisodeWithFile();

	const { result: page, statements } = await countStatements(() =>
		episodesService.getAll({ limit: 10, fields: "id,mediaFiles.id" }, new Set()),
	);

	expect(page.data).toEqual([{ id: "e-1", mediaFiles: [{ id: "mf-1" }] }]);
	expect(mediaFileStatements(statements)).toHaveLength(1);
});

test("a list read for a season without episodes answers an empty page", async () => {
	await seedEpisodeWithFile();

	const { result: page, statements } = await countStatements(() => episodesService.getAll({ seasonId: "season-missing" }, new Set()));

	expect(page.data).toEqual([]);
	expect(page.total).toBe(0);
	expect(mediaFileStatements(statements)).toHaveLength(0);
});

test("a restricted profile's episode list filters hidden titles in its page and count statements", async () => {
	await seedEpisodeWithFile("R");
	const client = db.client();
	await insertUsers(client, { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfilePolicies(client, {
		id: "policy-kids",
		name: "Kids",
		rules: { "content.restrictRatings": true, "content.allowedRatings": ["G"], "content.includeUnrated": false },
	});
	await insertProfiles(client, { id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });
	// Auth middleware resolves the profile before the route runs; warm that cache so the count is the route's own.
	await resolveProfilePolicy("profile-kids");

	const { result: page, statements } = await countStatements(() => episodesService.getAll({ limit: 10 }, new Set(), "profile-kids"));

	expect(page.data).toEqual([]);
	expect(page.total).toBe(0);
	expect(mediaFileStatements(statements)).toHaveLength(0);
	expect(statements).toHaveLength(2);
});

test("a by-id read for the route's empty include set answers the row without media files", async () => {
	await seedEpisodeWithFile();

	const { result: episode, statements } = await countStatements(() => episodesService.getById("e-1", undefined, undefined, new Set()));

	expect(episode.id).toBe("e-1");
	expect(episode.title).toBe("Pilot");
	expect(episode).not.toHaveProperty("mediaFiles");
	expect(mediaFileStatements(statements)).toHaveLength(0);
	expect(statements).toHaveLength(1);
});

test("a by-id read with actions included loads the media files the actions read", async () => {
	await seedEpisodeWithFile();

	const { result: episode, statements } = await countStatements(() =>
		episodesService.getById("e-1", undefined, undefined, new Set(["actions"])),
	);

	expect(episode.mediaFiles?.map((file) => file.id)).toEqual(["mf-1"]);
	expect(mediaFileStatements(statements)).toHaveLength(1);
});

test("an internal by-id read without an include set keeps the default media files", async () => {
	await seedEpisodeWithFile();

	const { result: episode, statements } = await countStatements(() => episodesService.getById("e-1"));

	expect(episode.mediaFiles?.map((file) => file.id)).toEqual(["mf-1"]);
	expect(episode.preferredMediaFileId).toBe("mf-1");
	expect(mediaFileStatements(statements)).toHaveLength(1);
});

test("a by-id read naming the preferred media file loads its files without the include", async () => {
	await seedEpisodeWithFile();

	const { result: episode, statements } = await countStatements(() =>
		episodesService.getById("e-1", { fields: "id,preferredMediaFileId" }, undefined, new Set()),
	);

	expect(episode).toEqual({ id: "e-1", preferredMediaFileId: "mf-1" });
	expect(mediaFileStatements(statements)).toHaveLength(1);
});

/** One show with three episodes in season 1 and two in season 2, so episode-number-only order would interleave them. */
async function seedTwoSeasonShow(): Promise<void> {
	const client = db.client();
	await insertMetadata(client, { id: "show-1", stableKey: "show-1", title: "Show", type: "tv_show", releaseDate: "2020-01-01" });
	await insertSeasons(client, [
		{ id: "season-1", stableKey: "season-1", metadataId: "show-1", seasonNumber: 1 },
		{ id: "season-2", stableKey: "season-2", metadataId: "show-1", seasonNumber: 2 },
	]);
	await insertEpisodes(client, [
		{ id: "e-s1p1", stableKey: "e-s1p1", seasonId: "season-1", episodeNumber: 1, title: "S1E1" },
		{ id: "e-s1p2", stableKey: "e-s1p2", seasonId: "season-1", episodeNumber: 2, title: "S1E2" },
		{ id: "e-s1p3", stableKey: "e-s1p3", seasonId: "season-1", episodeNumber: 3, title: "S1E3" },
		{ id: "e-s2p1", stableKey: "e-s2p1", seasonId: "season-2", episodeNumber: 1, title: "S2E1" },
		{ id: "e-s2p2", stableKey: "e-s2p2", seasonId: "season-2", episodeNumber: 2, title: "S2E2" },
	]);
}

test("a multi-season default list stays a limited page in season order across offset and cursor pages", async () => {
	await seedTwoSeasonShow();

	const { result: firstPage, statements } = await countStatements(() =>
		episodesService.getAll({ metadataId: "show-1", limit: 2, page: 1, fields: "id" }, new Set()),
	);

	expect(firstPage.data.map((row) => row.id)).toEqual(["e-s1p1", "e-s1p2"]);
	expect(firstPage.total).toBe(5);
	expect(firstPage.totalPages).toBe(3);
	// Only the series-context read and the page read are limited; the count is not, and nothing loads every row.
	expect(statements.filter((statement) => statement.includes("limit"))).toHaveLength(2);

	const secondPage = await episodesService.getAll({ metadataId: "show-1", limit: 2, page: 2, fields: "id" }, new Set());

	expect(secondPage.data.map((row) => row.id)).toEqual(["e-s1p3", "e-s2p1"]);

	const thirdPage = await episodesService.getAll({ metadataId: "show-1", limit: 2, page: 3, fields: "id" }, new Set());

	expect(thirdPage.data.map((row) => row.id)).toEqual(["e-s2p2"]);
	expect(thirdPage.hasMore).toBe(false);

	const cursorPage = await episodesService.getAll(
		{ metadataId: "show-1", limit: 2, fields: "title", cursor: "eyJ2IjoxLCJpZCI6ImUtczFwMiJ9" },
		new Set(),
	);

	expect(cursorPage.data.map((row) => row.title)).toEqual(["S1E3", "S2E1"]);
	// A cursor page restores the projected id the fields mask left out.
	expect(Object.keys(cursorPage.data[0] ?? {}).toSorted()).toEqual(["id", "title"]);
	expect(cursorPage.total).toBe(5);
});

test("a manual profile order keeps the full-load fallback in the manual order", async () => {
	await seedTwoSeasonShow();
	const client = db.client();
	await insertUsers(client, { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfiles(client, { id: "profile-1", userId: "user-1", name: "Ann" });
	await profilePreferencesRepository.setSeriesEpisodeOrder({
		profileId: "profile-1",
		metadataId: "show-1",
		ordering: { mode: "manual", episodeIds: ["e-s2p2", "e-s1p1"] },
	});
	// Warm the profile caches so the counted statements are the list read's own.
	await resolveProfilePolicy("profile-1");
	await profilePreferencesRepository.getSmartPlayPreferences({ profileId: "profile-1" });

	const { result: page, statements } = await countStatements(() =>
		episodesService.getAll({ metadataId: "show-1", limit: 2, page: 1, fields: "id" }, new Set(), "profile-1"),
	);

	expect(page.data.map((row) => row.id)).toEqual(["e-s2p2", "e-s1p1"]);
	expect(page.total).toBe(5);
	// The fallback loads every scoped row: only the series-context read carries a LIMIT.
	expect(statements.filter((statement) => statement.includes("limit"))).toHaveLength(1);
});

/** One show whose regular and special episodes share season and episode number, plus an episode of another show. */
async function seedTiedShow(): Promise<void> {
	const client = db.client();
	await insertMetadata(client, [
		{ id: "show-1", stableKey: "show-1", title: "Show", type: "tv_show", releaseDate: "2020-01-01" },
		{ id: "show-2", stableKey: "show-2", title: "Other", type: "tv_show", releaseDate: "2020-01-01" },
	]);
	await insertSeasons(client, [
		{ id: "season-1", stableKey: "season-1", metadataId: "show-1", seasonNumber: 1 },
		{ id: "season-2", stableKey: "season-2", metadataId: "show-2", seasonNumber: 1 },
	]);
	await insertEpisodes(client, [
		{ id: "e-regular", stableKey: "e-regular", seasonId: "season-1", episodeNumber: 1, episodeType: "regular", title: "Regular" },
		{ id: "e-special", stableKey: "e-special", seasonId: "season-1", episodeNumber: 1, episodeType: "special", title: "Special" },
		{ id: "e-next", stableKey: "e-next", seasonId: "season-1", episodeNumber: 2, episodeType: "regular", title: "Next" },
		{ id: "e-outside", stableKey: "e-outside", seasonId: "season-2", episodeNumber: 1, episodeType: "regular", title: "Outside" },
	]);
}

test("a cursor after the regular episode answers the special sharing its season and episode number", async () => {
	await seedTiedShow();

	const specialPage = await episodesService.getAll(
		{ metadataId: "show-1", limit: 1, fields: "id", cursor: "eyJ2IjoxLCJpZCI6ImUtcmVndWxhciJ9" },
		new Set(),
	);

	expect(specialPage.data.map((row) => row.id)).toEqual(["e-special"]);
	expect(specialPage.total).toBe(3);
	expect(specialPage.hasMore).toBe(true);

	const nextPage = await episodesService.getAll(
		{ metadataId: "show-1", limit: 1, fields: "id", cursor: "eyJ2IjoxLCJpZCI6ImUtc3BlY2lhbCJ9" },
		new Set(),
	);

	expect(nextPage.data.map((row) => row.id)).toEqual(["e-next"]);
	expect(nextPage.hasMore).toBe(false);
});

test("a cursor naming an episode of another series is refused in the limited default list", async () => {
	await seedTiedShow();

	await expect(
		episodesService.getAll({ metadataId: "show-1", limit: 1, fields: "id", cursor: "eyJ2IjoxLCJpZCI6ImUtb3V0c2lkZSJ9" }, new Set()),
	).rejects.toMatchObject({ category: "validation", code: "validation.invalid_cursor" });
});

test("getImages given the row's image id reads only the image, not the episode again", async () => {
	await seedEpisodeWithFile();
	await db
		.client()
		.insert(schema.images)
		.values({ id: "img-ep", stableKey: "img-ep", localPath: "/img/episode.jpg", contentType: "image/jpeg" });
	await insertEpisodes(db.client(), {
		id: "e-img",
		stableKey: "e-img",
		seasonId: "season-1",
		episodeNumber: 3,
		title: "Art",
		imageId: "img-ep",
	});

	const { result, statements } = await countStatements(() => episodesService.getImages("e-img", "img-ep"));

	expect(result).toHaveLength(1);
	expect(result[0]?.imageType).toBe("thumbnail");
	expect(result[0]?.data).toMatchObject({ id: "img-ep", localPath: "/img/episode.jpg", contentType: "image/jpeg" });
	expect(statements).toHaveLength(1);
});

test("getImages given a null image id answers no images without reading", async () => {
	const { result, statements } = await countStatements(() => episodesService.getImages("e-1", null));

	expect(result).toEqual([]);
	expect(statements).toHaveLength(0);
});

test("getImages without an image id still reads the episode row and answers its thumbnail", async () => {
	await seedEpisodeWithFile();
	await db
		.client()
		.insert(schema.images)
		.values({ id: "img-ep", stableKey: "img-ep", localPath: "/img/episode.jpg", contentType: "image/jpeg" });
	await insertEpisodes(db.client(), {
		id: "e-img",
		stableKey: "e-img",
		seasonId: "season-1",
		episodeNumber: 3,
		title: "Art",
		imageId: "img-ep",
	});

	const { result, statements } = await countStatements(() => episodesService.getImages("e-img"));

	expect(result[0]?.data).toMatchObject({ id: "img-ep" });
	expect(statements).toHaveLength(2);
});
