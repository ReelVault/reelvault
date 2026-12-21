import { describe, expect, test } from "bun:test";

import { changedRefreshColumns, type StoredRefreshValues } from "./refresh-values.utils";

const stored: StoredRefreshValues = {
	title: "Dune",
	originalTitle: "Dune",
	overview: "A duke's son.",
	tagline: null,
	releaseDate: "2021-10-22",
	status: "Released",
	budget: 165_000_000,
	revenue: 402_000_000,
	popularity: 100,
	hasMissingTranslation: false,
};

/** What a provider sends for the stored title: every stored value, and no tagline because the title has none. */
const provided = {
	title: "Dune",
	originalTitle: "Dune",
	overview: "A duke's son.",
	releaseDate: "2021-10-22",
	status: "Released",
	budget: 165_000_000,
	revenue: 402_000_000,
	popularity: 100,
	hasMissingTranslation: false,
};

describe("changedRefreshColumns", () => {
	test("reports nothing when the provider sends what is stored", () => {
		expect(changedRefreshColumns(stored, provided)).toEqual({});
	});

	test("reports only the columns whose value differs", () => {
		const values = { ...provided, overview: "A duke's son on Arrakis.", revenue: 407_000_000 };

		expect(changedRefreshColumns(stored, values)).toEqual({ overview: "A duke's son on Arrakis.", revenue: 407_000_000 });
	});

	test("fills a column that is empty in the stored row and ignores a key the provider left out", () => {
		expect(changedRefreshColumns(stored, { tagline: "Beyond fear, destiny awaits." })).toEqual({ tagline: "Beyond fear, destiny awaits." });
	});

	test.each([
		{ label: "a drift under one percent", popularity: 100.9, expected: {} },
		{ label: "a drop under one percent", popularity: 99.1, expected: {} },
		{ label: "a rise over one percent", popularity: 101.5, expected: { popularity: 101.5 } },
		{ label: "a drop over one percent", popularity: 98, expected: { popularity: 98 } },
	])("treats popularity as unchanged for $label", ({ popularity, expected }) => {
		expect(changedRefreshColumns(stored, { popularity })).toEqual(expected);
	});

	test("writes a popularity that leaves zero", () => {
		expect(changedRefreshColumns({ ...stored, popularity: 0 }, { popularity: 0.4 })).toEqual({ popularity: 0.4 });
	});

	test("reports a flipped missing-translation flag", () => {
		expect(changedRefreshColumns(stored, { hasMissingTranslation: true })).toEqual({ hasMissingTranslation: true });
	});
});
