import { beforeEach, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { insertMetadata, insertSeasons } from "../../../tests/helpers/rows.fixture";
import { countStatements } from "../../../tests/helpers/statement-count.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { seasonsService } from "./seasons.service";

const { client, sqlite } = useTestDatabase();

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

test("getImages given the row's image id reads only the image, not the season again", async () => {
	await client().insert(schema.images).values({ id: "img-1", stableKey: "img-1", localPath: "/img/season.jpg", contentType: "image/jpeg" });
	await insertSeasons(client(), { id: "season-img", stableKey: "season-img", metadataId: "show-1", seasonNumber: 2, imageId: "img-1" });

	const { result, statements } = await countStatements(sqlite(), () => seasonsService.getImages("season-img", "img-1"));

	expect(result).toHaveLength(1);
	expect(result[0]?.imageType).toBe("poster");
	expect(result[0]?.data).toMatchObject({ id: "img-1", localPath: "/img/season.jpg", contentType: "image/jpeg" });
	expect(statements).toHaveLength(1);
});

test("getImages given a null image id answers no images without reading", async () => {
	const { result, statements } = await countStatements(sqlite(), () => seasonsService.getImages("season-1", null));

	expect(result).toEqual([]);
	expect(statements).toHaveLength(0);
});

test("getImages without an image id still reads the season row and answers its poster", async () => {
	await client().insert(schema.images).values({ id: "img-1", stableKey: "img-1", localPath: "/img/season.jpg", contentType: "image/jpeg" });
	await insertSeasons(client(), { id: "season-img", stableKey: "season-img", metadataId: "show-1", seasonNumber: 2, imageId: "img-1" });

	const { result, statements } = await countStatements(sqlite(), () => seasonsService.getImages("season-img"));

	expect(result[0]?.data).toMatchObject({ id: "img-1" });
	expect(statements).toHaveLength(2);
});
