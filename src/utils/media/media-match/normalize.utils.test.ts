import { expect, test } from "bun:test";

import { SystemResourcesService } from "@/config/system-resources.service";

import { budgetsFromMemory } from "../../../../tests/helpers/budgets.helper";
import { type Arbitrary, checkProperty, custom } from "../../../../tests/helpers/property.helper";
import { extractYear, normalizeForFuzzy, normalizeTitle, normalizeTitleCacheMaxSize, releaseYear } from "./normalize.utils";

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

const REFERENCE_FOLD: Record<string, string> = {
	ß: "ss",
	æ: "ae",
	œ: "oe",
	ø: "o",
	ł: "l",
	đ: "d",
	ð: "d",
	þ: "th",
	ı: "i",
	ŋ: "ng",
	ĳ: "ij",
	ĸ: "k",
};

const REFERENCE_ROMAN: Record<string, string> = {
	i: "1",
	ii: "2",
	iii: "3",
	iv: "4",
	v: "5",
	vi: "6",
	vii: "7",
	viii: "8",
	ix: "9",
	x: "10",
};

const REFERENCE_DIACRITICS = /\p{M}/gu;
const REFERENCE_FOLDABLE = /[ßæœøłđðþıŋĳĸ]/gi;
const REFERENCE_EDITION =
	/\b(?:directors?\s+cut|extended(?:\s+cut|\s+edition)?|theatrical(?:\s+cut|\s+version)?|unrated(?:\s+cut|\s+version)?|uncut|remastered|imax(?:\s+edition)?|special\s+edition|final\s+cut|ultimate\s+cut)\b/gi;
const REFERENCE_PUNCTUATION = /[.'".,:()[\]\-_/]+/g;
const REFERENCE_WHITESPACE = /\s+/g;
const REFERENCE_LEADING_THE = /^the\s+/i;
const REFERENCE_YEAR = /^(\d{4})(?!\d)/;

/** The pre-optimization pipeline, kept here as the frozen reference the fast path must reproduce exactly. */
function referenceNormalizeTitle(value: string): string {
	const folded = value
		.toLowerCase()
		.normalize("NFD")
		.replaceAll(REFERENCE_DIACRITICS, "")
		.replaceAll(REFERENCE_FOLDABLE, (character) => REFERENCE_FOLD[character.toLowerCase()] ?? character);

	return folded
		.replaceAll(REFERENCE_EDITION, " ")
		.replaceAll(REFERENCE_PUNCTUATION, " ")
		.replaceAll(REFERENCE_WHITESPACE, " ")
		.trim()
		.replace(REFERENCE_LEADING_THE, "")
		.split(" ")
		.map((word) => REFERENCE_ROMAN[word] ?? word)
		.join(" ");
}

function referenceExtractYear(date: string | undefined): number | undefined {
	const year = Number(REFERENCE_YEAR.exec(date ?? "")?.[1]);

	return year > 0 ? year : undefined;
}

// Sampled from the real catalog plus unicode/edge cases: diacritics, CJK, emoji,
// stray whitespace, leading "the", punctuation, edition phrases, roman tokens, years.
const CORPUS_TITLES: string[] = [
	"#Jestem M. Misfit",
	"'Ohana: Najcenniejszy skarb",
	"12 gniewnych ludzi",
	"13 Dzielnica: Ultimatum",
	"47 Mieczy Zemsty. Upadek Zamku Ako",
	"101 dalmatyńczyków",
	"2001: Odyseja kosmiczna",
	"Żółć Łódź",
	"ǿ",
	"Ǣon Flux",
	"Café del Mar",
	"Café",
	"Naïve Approaches",
	"Łódź",
	"Øresund",
	"Đorđe",
	"Straße",
	"Æon Flux",
	"Œuvre",
	"Þingvellir",
	"ıspanak",
	"千と千尋の神隠し",
	"한국 영화 제목",
	"流浪地球 2",
	"😀😀 movie night",
	"🎬 Film 2020",
	"  The Matrix  ",
	"Blade   Runner",
	"The\tMatrix",
	"\n Dune \n",
	"The Matrix",
	"the matrix",
	"THE MATRIX",
	"The",
	"The ",
	"Theory of Everything",
	"The The Movie",
	"Spider-Man",
	"A.I. Artificial Intelligence",
	"What If...?",
	"2001: A Space Odyssey",
	"Fast & Furious",
	"9 1/2 tygodnia",
	"Blade Runner Final Cut",
	"Movie Directors Cut",
	"Movie Director Cut",
	"Movie Extended Edition",
	"Movie Extended",
	"Extended Family",
	"Final Destination",
	"Special Story",
	"Special Edition",
	"Ultimate Cut Movie",
	"The Ultimate Cut",
	"Theatrical Version X",
	"Unrated Cut",
	"IMAX Edition Film",
	"IMAX",
	"Remastered Classic",
	"Director's Cut",
	"Star Wars Episode IV",
	"Rocky II",
	"Movie V",
	"Movie X",
	"I Robot",
	"Civil War I",
	"Movie III",
	"Movie VIII",
	"1999 2020 Movie 2021",
	"",
	"   ",
	"...",
	"A",
	"a",
	"9",
	"&",
	"The I V X",
	"Iron Man",
	"Final Destination 5",
	"Director Notes",
	"Movie_Title",
	"M*A*S*H",
	"Movie!",
	"WALL·E",
	"  Leading and trailing  ",
	"Multi  Space   Title",
	"Tab\tSeparated\tTitle",
	"MixedCASE Title 123",
	"12345",
	"0000",
	"Émigré",
	"Se7en",
	"127 Godzin",
];

const CORPUS_DATES: Array<string | undefined> = [
	"2020",
	"2020-05-01",
	"1999-12-31",
	"2020/05/01",
	"202",
	"12345",
	"0000",
	"0001",
	"",
	undefined,
	"abcd",
	"9999",
	"10000",
	"20205",
	" 2020",
	"２０２０",
	"2020extra",
	"202a",
	"02020",
];

test("halves the title cache at 1 GiB and floors it when RAM is unknown", () => {
	expect(budgetsFromMemory(normalizeTitleCacheMaxSize, [1, 2, 32])).toEqual([5_000, 10_000, 10_000]);
	expect(normalizeTitleCacheMaxSize(new SystemResourcesService({ totalMemoryKiB: () => undefined }))).toBe(4_000);
});

test("title normalization reproduces the previous pipeline on the real and unicode corpus", () => {
	for (const value of CORPUS_TITLES) expect(normalizeTitle(value)).toBe(referenceNormalizeTitle(value));
});

test("year extraction reproduces the previous regex on the date corpus", () => {
	for (const value of CORPUS_DATES) expect(extractYear(value)).toBe(referenceExtractYear(value));
});

test("lowercases clean titles and rewrites only leading the, roman tokens and edition phrases", () => {
	expect(normalizeTitle("Iron Man")).toBe("iron man");
	expect(normalizeTitle("Final Destination")).toBe("final destination");
	expect(normalizeTitle("The")).toBe("the");
	expect(normalizeTitle("The I")).toBe("1");
	expect(normalizeTitle("Movie IV")).toBe("movie 4");
	expect(normalizeTitle("Blade Runner Final Cut")).toBe("blade runner");
	expect(normalizeTitle("A.I. Artificial Intelligence")).toBe("a 1 artificial intelligence");
});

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
