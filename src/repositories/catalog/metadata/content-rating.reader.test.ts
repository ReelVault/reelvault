import { expect, test } from "bun:test";
import { insertMetadata } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { countContentRatings } from "./content-rating.reader";

const db = useTestDatabase();

test("counts padded ratings under their trimmed value and drops blank ones", async () => {
	await insertMetadata(db.client(), [
		{ id: "padded", stableKey: "padded", title: "Padded", type: "movie", releaseDate: "2020-01-01", contentRating: " PG " },
		{ id: "plain", stableKey: "plain", title: "Plain", type: "movie", releaseDate: "2020-01-01", contentRating: "PG" },
		{ id: "restricted", stableKey: "restricted", title: "Restricted", type: "movie", releaseDate: "2020-01-01", contentRating: "R" },
		{ id: "blank", stableKey: "blank", title: "Blank", type: "movie", releaseDate: "2020-01-01", contentRating: "   " },
	]);

	expect(await countContentRatings()).toEqual([
		{ value: "PG", titleCount: 2 },
		{ value: "R", titleCount: 1 },
	]);
});
