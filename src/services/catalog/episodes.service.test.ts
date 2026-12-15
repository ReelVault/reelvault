import { afterEach, expect, spyOn, test } from "bun:test";
import { clearCountCache } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";
import { providerService } from "@/plugins/capabilities/provider.service";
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
