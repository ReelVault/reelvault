import { expect, spyOn, test } from "bun:test";
import { parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { insertEpisodes, insertMetadata, insertSeasons } from "../../../tests/helpers/rows.fixture";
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
	).toBe("absoluteNumber,airDate,episodeNumber,id,overview,seasonId,title");
	expect(rows.find((row) => row.id === "episode-regular")).toEqual({
		id: "episode-regular",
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
