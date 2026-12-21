import { expect, spyOn, test } from "bun:test";

import { parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { clearCountCache } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";

import {
	insertEpisodes,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertSeasons,
	selectEpisodes,
} from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { episodesRepository } from "./episodes.repository";

const db = useTestDatabase();

/** One show with a regular and a special episode 1 in season 1, a special-only episode 2, and a regular episode 1 in season 2. */
async function seedShow(): Promise<void> {
	const client = db.client();
	await insertMetadata(client, { id: "show-1", stableKey: "show-1", title: "Show", type: "tv_show", releaseDate: "2020-01-01" });
	await insertSeasons(client, [
		{ id: "season-1", stableKey: "season-1", metadataId: "show-1", seasonNumber: 1 },
		{ id: "season-2", stableKey: "season-2", metadataId: "show-1", seasonNumber: 2 },
	]);
	await insertEpisodes(client, [
		{ id: "episode-regular", stableKey: "episode-regular", seasonId: "season-1", episodeNumber: 1, episodeType: "regular", title: "Pilot" },
		{
			id: "episode-special",
			stableKey: "episode-special",
			seasonId: "season-1",
			episodeNumber: 1,
			episodeType: "special",
			title: "Special",
		},
		{
			id: "episode-special-2",
			stableKey: "episode-special-2",
			seasonId: "season-1",
			episodeNumber: 2,
			episodeType: "special",
			title: "Bonus",
		},
		{ id: "episode-s2e1", stableKey: "episode-s2e1", seasonId: "season-2", episodeNumber: 1, episodeType: "regular", title: "Return" },
	]);
}

test("a page naming no media files answers only the named fields", async () => {
	await seedShow();

	const rows = await episodesRepository.findMany({ fields: parseFields({ fields: "id,title" }) });
	const pilot = rows.find((row) => row.id === "episode-regular");

	expect(
		Object.keys(pilot ?? {})
			.toSorted()
			.join(","),
	).toBe("id,title");
	expect(pilot?.title).toBe("Pilot");
});

test("a cursor page answers the tied episodes after the cursor with its cursor", async () => {
	await seedShow();

	const page = await episodesRepository.findPage({ limit: 2, cursor: "eyJ2IjoxLCJpZCI6ImVwaXNvZGUtcmVndWxhciJ9" });

	expect(page.data.map((row) => row.id)).toEqual(["episode-s2e1", "episode-special"]);
	expect(page.hasMore).toBe(true);
	expect(page.nextCursor).toBe("eyJ2IjoxLCJpZCI6ImVwaXNvZGUtc3BlY2lhbCJ9");

	const lastPage = await episodesRepository.findPage({ limit: 2, cursor: "eyJ2IjoxLCJpZCI6ImVwaXNvZGUtc3BlY2lhbCJ9" });

	expect(lastPage.data.map((row) => row.id)).toEqual(["episode-special-2"]);
	expect(lastPage.hasMore).toBe(false);
	expect(lastPage.nextCursor).toBeUndefined();
});

test("findBySeasonIds answers only the columns season sync reads, for the requested seasons", async () => {
	await seedShow();

	const rows = (await episodesRepository.findBySeasonIds(["season-1"])).toSorted((a, b) => a.id.localeCompare(b.id));

	expect(rows.map((row) => row.id)).toEqual(["episode-regular", "episode-special", "episode-special-2"]);
	expect(
		Object.keys(rows[0] ?? {})
			.toSorted()
			.join(","),
	).toBe("absoluteNumber,airDate,episodeNumber,id,imageId,overview,seasonId,stableKey,title");
	expect(rows.find((row) => row.id === "episode-regular")).toEqual({
		id: "episode-regular",
		stableKey: "episode-regular",
		imageId: null,
		seasonId: "season-1",
		episodeNumber: 1,
		absoluteNumber: null,
		title: "Pilot",
		overview: null,
		airDate: null,
	});
	expect(await episodesRepository.findBySeasonIds([])).toEqual([]);
});

test("findIdByMetadataSeasonAndNumber returns the regular episode when a special shares its number", async () => {
	await seedShow();

	expect(await episodesRepository.findIdByMetadataSeasonAndNumber("show-1", 1, 1, "regular")).toEqual({ id: "episode-regular" });
});

test("findIdByMetadataSeasonAndNumber returns undefined for a regular episode when only a special has the number", async () => {
	await seedShow();

	expect(await episodesRepository.findIdByMetadataSeasonAndNumber("show-1", 1, 2, "regular")).toBeUndefined();
	expect(await episodesRepository.findIdByMetadataSeasonAndNumber("show-1", 1, 2, "special")).toEqual({ id: "episode-special-2" });
});

test("findIdByMetadataSeasonAndNumber returns the episode of the requested season", async () => {
	await seedShow();

	expect(await episodesRepository.findIdByMetadataSeasonAndNumber("show-1", 2, 1)).toEqual({ id: "episode-s2e1" });
});

test("findIdByMetadataSeasonAndNumber returns undefined for a season the show does not have", async () => {
	await seedShow();

	expect(await episodesRepository.findIdByMetadataSeasonAndNumber("show-1", 9, 1)).toBeUndefined();
	expect(await episodesRepository.findIdByMetadataSeasonAndNumber("show-2", 1, 1)).toBeUndefined();
});

/** One show whose first episode carries a media file and whose second carries none. */
async function seedEpisodeWithFile(): Promise<void> {
	const client = db.client();
	await insertLibraries(client, { id: "lib-tv", name: "TV", type: "tv_shows" });
	await insertMetadata(client, { id: "show-1", stableKey: "show-1", title: "Show", type: "tv_show", releaseDate: "2020-01-01" });
	await insertSeasons(client, { id: "season-1", stableKey: "season-1", metadataId: "show-1", seasonNumber: 1 });
	await insertEpisodes(client, [
		{ id: "e-1", stableKey: "e-1", seasonId: "season-1", episodeNumber: 1, title: "Pilot" },
		{ id: "e-2", stableKey: "e-2", seasonId: "season-1", episodeNumber: 2, title: "Second" },
	]);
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

test("a default page loads each episode's media files in one media-files statement", async () => {
	await seedEpisodeWithFile();

	const { result: page, statements } = await countStatements(() => episodesRepository.findPage({ limit: 10 }));

	expect(page.data.find((row) => row.id === "e-1")?.mediaFiles?.map((file) => file.id)).toEqual(["mf-1"]);
	expect(page.data.find((row) => row.id === "e-1")?.preferredMediaFileId).toBe("mf-1");
	expect(page.data.find((row) => row.id === "e-2")?.mediaFiles).toEqual([]);
	expect(page.data.find((row) => row.id === "e-2")?.preferredMediaFileId).toBeNull();
	expect(mediaFileStatements(statements)).toHaveLength(1);
	expect(statements).toHaveLength(3);
});

test("a projected episode read naming the preferred media file returns only that projection", async () => {
	await seedEpisodeWithFile();

	const row = await episodesRepository.findByPrimaryId({
		primaryId: "e-1",
		fields: parseFields({ fields: "id,preferredMediaFileId" }),
	});

	expect(Object.keys(row ?? {}).toSorted()).toEqual(["id", "preferredMediaFileId"]);
	expect(row?.id).toBe("e-1");
	expect(row?.preferredMediaFileId).toBe("mf-1");
});

test("a page with the media-files gate off answers the episode rows without media files", async () => {
	await seedEpisodeWithFile();

	const { result: page, statements } = await countStatements(() =>
		episodesRepository.findPage({ limit: 10 }, { includeMediaFiles: false }),
	);

	const pilot = page.data.find((row) => row.id === "e-1");
	expect(page.data.map((row) => row.id)).toEqual(["e-1", "e-2"]);
	expect(pilot?.title).toBe("Pilot");
	expect(pilot).not.toHaveProperty("mediaFiles");
	expect(mediaFileStatements(statements)).toHaveLength(0);
	expect(statements).toHaveLength(2);
});

test("a gated-off cursor page answers the next episode without media files", async () => {
	await seedEpisodeWithFile();

	const { result: page, statements } = await countStatements(() =>
		episodesRepository.findPage({ limit: 1, cursor: "eyJ2IjoxLCJpZCI6ImUtMSJ9" }, { includeMediaFiles: false }),
	);

	expect(page.data.map((row) => row.id)).toEqual(["e-2"]);
	expect(page.hasMore).toBe(false);
	expect(page.data[0]).not.toHaveProperty("mediaFiles");
	expect(mediaFileStatements(statements)).toHaveLength(0);
});

test("a default episode read loads its media files from the bundled statement", async () => {
	await seedEpisodeWithFile();

	const { result: episode, statements } = await countStatements(() =>
		episodesRepository.findByPrimaryId({ primaryId: "e-1", fields: parseFields({}) }),
	);

	expect(episode?.mediaFiles?.map((file) => file.id)).toEqual(["mf-1"]);
	expect(mediaFileStatements(statements)).toHaveLength(1);
	expect(statements).toHaveLength(1);
});

test("an episode read with the media-files gate off answers the row without media files", async () => {
	await seedEpisodeWithFile();

	const { result: episode, statements } = await countStatements(() =>
		episodesRepository.findByPrimaryId({ primaryId: "e-1", fields: parseFields({}), includeMediaFiles: false }),
	);

	expect(episode?.id).toBe("e-1");
	expect(episode?.title).toBe("Pilot");
	expect(episode).not.toHaveProperty("mediaFiles");
	expect(mediaFileStatements(statements)).toHaveLength(0);
	expect(statements).toHaveLength(1);
});

test("findIdByMetadataSeasonAndNumber reads one statement", async () => {
	await seedShow();
	const sqlite = db.sqlite();
	const query = sqlite.query.bind(sqlite);
	let statements = 0;
	spyOn(sqlite, "query").mockImplementation((sql: string) => {
		statements++;

		return query(sql);
	});

	const row = await episodesRepository.findIdByMetadataSeasonAndNumber("show-1", 2, 1);

	expect(row).toEqual({ id: "episode-s2e1" });
	expect(statements).toBe(1);
});

test("a 480-row series page hydrates every episode field and drops the ordering facts", async () => {
	const client = db.client();
	await insertMetadata(client, { id: "show-1", stableKey: "show-1", title: "Show", type: "tv_show", releaseDate: "2020-01-01" });
	await insertSeasons(client, { id: "season-1", stableKey: "season-1", metadataId: "show-1", seasonNumber: 1 });
	await insertEpisodes(
		client,
		Array.from({ length: 480 }, (_, index) => ({
			id: `episode-${index}`,
			stableKey: `episode-${index}`,
			seasonId: "season-1",
			episodeNumber: index,
			title: `Episode ${index}`,
		})),
	);

	const rows = await episodesRepository.findScopedForOrdering({ seasonId: "season-1" });
	const page = await episodesRepository.projectEpisodePage(rows, { includeMediaFiles: false });

	expect(rows).toHaveLength(480);
	expect(page).toHaveLength(480);
	const keys = "absoluteNumber,airDate,createdAt,episodeNumber,episodeType,id,imageId,overview,seasonId,stableKey,title,updatedAt";
	for (const row of page) expect(Object.keys(row).toSorted().join(",")).toBe(keys);

	const stored = (await selectEpisodes(client)).find((row) => row.id === "episode-0");
	if (!stored) throw new Error("Expected the seeded episode");
	expect(page[0]).toMatchObject({
		id: "episode-0",
		stableKey: "episode-0",
		seasonId: "season-1",
		imageId: null,
		episodeType: "regular",
		episodeNumber: 0,
		absoluteNumber: null,
		title: "Episode 0",
		overview: null,
		airDate: null,
		createdAt: stored.createdAt.toISOString(),
		updatedAt: stored.updatedAt.toISOString(),
	});
});
