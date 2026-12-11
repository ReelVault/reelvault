import { expect, test } from "bun:test";
import { type Arbitrary, checkProperty, custom } from "../../../../tests/helpers/property.helper";
import { normalizeForFuzzy, normalizeTitle, releaseYear } from "./normalize.utils";

const COMBINING_MARK = /\p{M}/u;

test("keeps a positive year from an ISO date", () => {
	expect(releaseYear("2024-05-01")).toBe(2024);
	expect(releaseYear(null)).toBeUndefined();
	expect(releaseYear("not-a-date")).toBeUndefined();
});

test("applies an inclusive plausible-year floor", () => {
	expect(releaseYear("1800-01-01")).toBe(1800);
	expect(releaseYear("1800-01-01", { minYear: 1801 })).toBeUndefined();
	expect(releaseYear("1801-01-01", { minYear: 1801 })).toBe(1801);
});

test("folds a precomposed stroke letter after removing its accent", () => {
	expect(normalizeForFuzzy("ǿ")).toBe("o");
	expect(normalizeForFuzzy("Ǣon")).toBe("aeon");
});

function unicodeText(): Arbitrary<string> {
	return custom((random) => {
		const length = Math.floor(random() * 16);
		let value = "";
		for (let index = 0; index < length; index++) {
			const bucket = Math.floor(random() * 3);
			let raw = 0x300 + Math.floor(random() * 0x70);
			if (bucket === 0) raw = 0x20 + Math.floor(random() * 0x5f);
			else if (bucket === 1) raw = Math.floor(random() * 0x3000);
			value += String.fromCodePoint(raw >= 0xd800 && raw <= 0xdfff ? 0xfffd : raw);
		}

		return value;
	});
}

test("fuzzy normalization is a canonical form", () => {
	checkProperty(
		unicodeText(),
		(value) => {
			const once = normalizeForFuzzy(value);
			expect(normalizeForFuzzy(once)).toBe(once);
			expect(once).toBe(once.toLowerCase());
			expect(COMBINING_MARK.test(once)).toBe(false);
		},
		{ runs: 500, seed: 0x4e4f524d },
	);
});

test("title normalization yields lowercase text without combining marks", () => {
	checkProperty(
		unicodeText(),
		(value) => {
			const normalized = normalizeTitle(value);
			expect(normalized).toBe(normalized.toLowerCase());
			expect(COMBINING_MARK.test(normalized)).toBe(false);
		},
		{ runs: 500, seed: 0x5449544c },
	);
});

test("title normalization builds on fuzzy normalization", () => {
	checkProperty(
		unicodeText(),
		(value) => {
			const title = normalizeTitle(value);
			expect(normalizeTitle(normalizeForFuzzy(value))).toBe(title);
			expect(normalizeForFuzzy(title)).toBe(title);
		},
		{ runs: 500, seed: 0x53484152 },
	);
});
