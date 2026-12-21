import { beforeEach, expect, test } from "bun:test";

import { insertMetadata } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { findByTitleAndType } from "./lookup.reader";

const db = useTestDatabase();

beforeEach(async () => {
	await insertMetadata(db.client(), [
		{
			id: "m-original",
			stableKey: "m-original",
			title: "Localized Title",
			originalTitle: "Alpha",
			type: "movie",
			releaseDate: "2020-01-01",
		},
		{ id: "m-title", stableKey: "m-title", title: "Alpha", originalTitle: "Elsewhere", type: "movie", releaseDate: "2020-01-01" },
		{
			id: "show-original",
			stableKey: "show-original",
			title: "Show",
			originalTitle: "Gamma",
			type: "tv_show",
			releaseDate: "2020-01-01",
		},
	]);
});

test("prefers the local title over another row's original title", async () => {
	expect((await findByTitleAndType("movie", "Alpha"))?.id).toBe("m-title");
});

test("falls back to the original title when no local title matches", async () => {
	expect((await findByTitleAndType("tv_show", "Gamma"))?.id).toBe("show-original");
});

test("keeps the lookup scoped to the requested type", async () => {
	expect(await findByTitleAndType("movie", "Gamma")).toBeUndefined();
});
