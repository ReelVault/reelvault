import { beforeEach, expect, test } from "bun:test";
import { insertMetadata, insertSeasons } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { seasonsService } from "./seasons.service";

const { client } = useTestDatabase();

beforeEach(async () => {
	await insertMetadata(client(), { id: "show-1", stableKey: "show-1", title: "Show", type: "tv_show", releaseDate: "2026-01-01" });
	await insertSeasons(client(), { id: "season-1", stableKey: "season-1", metadataId: "show-1", seasonNumber: 1 });
});

test("getById returns the season row other callers already receive, with no episodes or images", async () => {
	const season = await seasonsService.getById("season-1");

	expect(Object.keys(season).toSorted().join(",")).toBe(
		"airDate,createdAt,id,imageId,metadataId,name,overview,seasonNumber,stableKey,status,updatedAt",
	);
	expect(season.id).toBe("season-1");
	expect(season.metadataId).toBe("show-1");
	expect(season.seasonNumber).toBe(1);
});
