import { describe, expect, test } from "bun:test";
import { bigramDice, writeBigramCodes } from "./bigram.utils";
import { boundedLevenshtein, fuzzyTitleDistance, fuzzyTitleDistancePrepared, prepareFuzzyQuery } from "./fuzzy.matcher";
import { extractYear, normalizeForFuzzy, normalizeTitle } from "./normalize.utils";
import { generateQueryVariants } from "./query-variants.utils";
import { pickBestMatch, pickBestMatchFromScored, rankCandidates } from "./ranking.utils";
import { isSequelMismatch, prepareTitleCached, scoreCandidate } from "./score.constants";
import {
	normalizeSearchText,
	prepareSearchNeedle,
	titlePrefixPatterns,
	titleSearchRelevance,
	titleSearchRelevancePrepared,
} from "./search-relevance.utils";

/** Independent multiset-intersection Dice coefficient — the value the hash table must reproduce. */
function referenceBigramDice(a: readonly number[], b: readonly number[]): number {
	if (a.length === 0 || b.length === 0) return 0;

	const counts = new Map<number, number>();
	for (const code of b) counts.set(code, (counts.get(code) ?? 0) + 1);

	let matches = 0;
	for (const code of a) {
		const count = counts.get(code) ?? 0;
		if (count > 0) {
			counts.set(code, count - 1);
			matches++;
		}
	}

	return (2 * matches) / (a.length + b.length);
}

function seededRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = Math.imul(state ^ (state >>> 15), 1 | state);
		value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);

		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}

describe("normalizeForFuzzy", () => {
	test("lowercases and strips diacritics like the FTS tokenizer", () => {
		expect(normalizeForFuzzy("Żółć Łódź")).toBe("zolc lodz");
		expect(normalizeForFuzzy("Incepcja")).toBe("incepcja");
	});

	test("folds ligatures and non-decomposing letters", () => {
		expect(normalizeForFuzzy("Straße Æon Œuvre Þingvellir Đorđe")).toBe("strasse aeon oeuvre thingvellir dorde");
	});
});

describe("normalizeTitle", () => {
	test("transliterates stroke letters and ligatures like the fuzzy matcher", () => {
		expect(normalizeTitle("Łódź")).toBe("lodz");
		expect(normalizeTitle("Øresund")).toBe("oresund");
		expect(normalizeTitle("Đorđe")).toBe("dorde");
		expect(normalizeTitle("Straße")).toBe("strasse");
		expect(normalizeTitle("Æon Flux")).toBe("aeon flux");
		expect(normalizeTitle("Œuvre")).toBe("oeuvre");
	});
});

test("scores a transliterated provider title as a confident match", () => {
	const query = prepareTitleCached("Łódź");
	const result = scoreCandidate(query, { title: "Lodz", releaseDate: "2023-01-01", popularity: 50 }, 2023);

	expect(result.titleScore).toBe(1);
	expect(result.score).toBeCloseTo(0.903905982465371, 10);
});

describe("boundedLevenshtein", () => {
	test("measures single-character typos", () => {
		expect(boundedLevenshtein("incepion", "inception", 2)).toBe(1);
		expect(boundedLevenshtein("inceptio", "inception", 2)).toBe(1);
	});

	test("returns null once the distance provably exceeds the cap", () => {
		expect(boundedLevenshtein("abcd", "zzzzzz", 2)).toBeNull();
		expect(boundedLevenshtein("star trek", "star wars", 4)).toBe(4);
		expect(boundedLevenshtein("star trek", "star wars", 3)).toBeNull();
	});

	test("boundedLevenshtein counts a transposition as two edits", () => {
		expect(boundedLevenshtein("teh", "the", 2)).toBe(2);
	});
});

describe("fuzzyTitleDistance", () => {
	test("matches any word of the title", () => {
		expect(fuzzyTitleDistance("incepton", "Inception", 2)).toBe(1);
		expect(fuzzyTitleDistance("warsaw", "Warsaw Pact: Legacy", 2)).toBe(0);
	});

	test("is diacritic-insensitive on both sides", () => {
		expect(fuzzyTitleDistance("żółć", "Żółć żeberka", 1)).toBe(0);
	});

	test("rejects candidates beyond the threshold", () => {
		expect(fuzzyTitleDistance("abcd", "A Quiet Place", 1)).toBeNull();
	});

	test("scores every candidate from one prepared query", () => {
		const prepared = prepareFuzzyQuery("żółć", 1);

		expect(fuzzyTitleDistancePrepared(prepared, "Żółć żeberka")).toBe(0);
		expect(fuzzyTitleDistancePrepared(prepared, "A Quiet Place")).toBeNull();
	});
});

test("picks best match when filename is English and provider title is translated but originalTitle matches", () => {
	const candidates = [
		{
			title: "Skazani na Shawshank",
			originalTitle: "The Shawshank Redemption",
			releaseDate: "1994-09-23",
			popularity: 130,
			voteCount: 26000,
		},
		{
			title: "Shawshank: Za murami",
			originalTitle: "Shawshank: Behind the Walls",
			releaseDate: "2001-05-10",
			popularity: 5,
			voteCount: 12,
		},
	];

	const ranked = rankCandidates(candidates, "The Shawshank Redemption", 1994);
	expect(ranked[0]?.item.title).toBe("Skazani na Shawshank");
	expect(ranked[0]?.score).toBeCloseTo(0.9785156429392036, 10);

	const bestMatch = pickBestMatch(candidates, "The Shawshank Redemption", 1994, 0.45);
	expect(bestMatch?.item.title).toBe("Skazani na Shawshank");
});

test("matches English filename for Die Hard with Polish title Szklana pułapka", () => {
	const candidates = [
		{
			title: "Szklana pułapka",
			originalTitle: "Die Hard",
			releaseDate: "1988-07-15",
			popularity: 80,
			voteCount: 11000,
		},
		{
			title: "Szklana pułapka 2",
			originalTitle: "Die Hard 2",
			releaseDate: "1990-07-02",
			popularity: 45,
			voteCount: 5000,
		},
	];

	const bestMatch = pickBestMatch(candidates, "Die Hard", 1988, 0.45);
	expect(bestMatch?.item.title).toBe("Szklana pułapka");
	expect(bestMatch?.score).toBeCloseTo(0.9697651320333132, 10);
});

test("tolerates 1-year discrepancy in release dates", () => {
	const candidates = [
		{
			title: "Incepcja",
			originalTitle: "Inception",
			releaseDate: "2010-07-15",
			popularity: 150,
			voteCount: 35000,
		},
	];

	const ranked = rankCandidates(candidates, "Inception", 2011);
	expect(ranked[0]?.score).toBeCloseTo(0.9213933323224581, 10);
	expect(ranked[0]?.yearScore).toBe(0.8);
});

test("cleans edition noise from query variants", () => {
	const variants = generateQueryVariants("Blade Runner 2049 Directors Cut");
	expect(variants).toContain("Blade Runner 2049");
});

test("strips a trailing year-plus-dash recognition leftover from query variants", () => {
	const variants = generateQueryVariants("Game of Thrones (2011) -");
	expect(variants).toEqual(["Game of Thrones (2011) -", "Game of Thrones"]);
});

test("keeps a plain title untouched as the first query variant", () => {
	expect(generateQueryVariants("Matrix")[0]).toBe("Matrix");
});

test("accurately picks Iron Man (2008) over Iron Man 2 and Iron Man 3 even without year", () => {
	const candidates = [
		{
			title: "Iron Man 3",
			originalTitle: "Iron Man 3",
			originalLanguage: "en",
			releaseDate: "2013-04-18",
			popularity: 90,
			voteCount: 22000,
		},
		{
			title: "Iron Man",
			originalTitle: "Iron Man",
			originalLanguage: "en",
			releaseDate: "2008-04-30",
			popularity: 85,
			voteCount: 25000,
		},
		{
			title: "Iron Man 2",
			originalTitle: "Iron Man 2",
			originalLanguage: "en",
			releaseDate: "2010-04-28",
			popularity: 70,
			voteCount: 20000,
		},
	];

	// Without year specified
	const bestWithoutYear = pickBestMatch(candidates, "Iron Man", undefined, 0.45);
	expect(bestWithoutYear?.item.title).toBe("Iron Man");

	// With year 2008 specified
	const bestWithYear = pickBestMatch(candidates, "Iron Man", 2008, 0.45);
	expect(bestWithYear?.item.title).toBe("Iron Man");
});

test("accurately picks Iron Man 3 when searching for Iron Man 3", () => {
	const candidates = [
		{
			title: "Iron Man",
			originalTitle: "Iron Man",
			originalLanguage: "en",
			releaseDate: "2008-04-30",
			popularity: 85,
			voteCount: 25000,
		},
		{
			title: "Iron Man 3",
			originalTitle: "Iron Man 3",
			originalLanguage: "en",
			releaseDate: "2013-04-18",
			popularity: 90,
			voteCount: 22000,
		},
	];

	const bestMatch = pickBestMatch(candidates, "Iron Man 3", 2013, 0.45);
	expect(bestMatch?.item.title).toBe("Iron Man 3");
});

test("picks Marvel's What If...? over obscure series with identical name", () => {
	const candidates = [
		{
			title: "What If",
			originalTitle: "ホワット・イフ",
			originalLanguage: "ja",
			releaseDate: "1995-04-01",
			popularity: 3,
			voteCount: 12,
		},
		{
			title: "Was wäre wenn...?",
			originalTitle: "What If...?",
			originalLanguage: "en",
			releaseDate: "2021-08-11",
			popularity: 120,
			voteCount: 42000,
		},
	];

	const bestMatch = pickBestMatch(candidates, "What If", undefined, 0.45);
	expect(bestMatch?.item.title).toBe("Was wäre wenn...?");
});

test("distinguishes Dune from Dune Part Two", () => {
	const candidates = [
		{
			title: "Diuna: Część druga",
			originalTitle: "Dune: Part Two",
			originalLanguage: "en",
			releaseDate: "2024-02-27",
			popularity: 180,
			voteCount: 8000,
		},
		{
			title: "Der Wüstenplanet",
			originalTitle: "Dune",
			originalLanguage: "en",
			releaseDate: "2021-09-15",
			popularity: 140,
			voteCount: 11000,
		},
	];

	const bestMatch = pickBestMatch(candidates, "Dune", 2021, 0.45);
	expect(bestMatch?.item.title).toBe("Der Wüstenplanet");
});

test("isSequelMismatch correctly respects originalTitle for The Fate of the Furious vs a localized title", () => {
	// The Fate of the Furious is the English title of Fast & Furious 8 (translated as "Rápidos y furiosos 8" in Spanish)
	const candidate = {
		title: "Rápidos y furiosos 8",
		originalTitle: "The Fate of the Furious",
	};

	expect(isSequelMismatch("The Fate of the Furious", candidate)).toBe(false);
	expect(isSequelMismatch("Rápidos y furiosos 8", candidate)).toBe(false);

	// But searching for Furious 7 against Rápidos y furiosos 8 should be a mismatch
	expect(isSequelMismatch("Furious 7", candidate)).toBe(true);

	// Searching for Iron Man (part 1) against Iron Man 3 is a mismatch
	expect(isSequelMismatch("Iron Man", { title: "Iron Man 3", originalTitle: "Iron Man 3" })).toBe(true);
});

describe("normalizeSearchText", () => {
	test("folds diacritics, whitespace and punctuation into space-separated words", () => {
		expect(normalizeSearchText("  Dom!\tŻółć ")).toBe("dom zolc");
	});
});

describe("titlePrefixPatterns", () => {
	test("covers case variants of a single word", () => {
		expect(titlePrefixPatterns("dom")).toEqual(["dom*", "Dom*", "DOM*"]);
	});

	test("capitalizes every word of a multi-word term", () => {
		expect(titlePrefixPatterns("spider-man")).toEqual(["spider man*", "Spider man*", "Spider Man*", "SPIDER MAN*"]);
	});

	test("produces no pattern for a term without words", () => {
		expect(titlePrefixPatterns("!!!")).toEqual([]);
	});
});

describe("titleSearchRelevance", () => {
	test("matches a title across query whitespace and punctuation", () => {
		expect(titleSearchRelevance("dom  dobry", "Dom dobry")).toBe(0);
		expect(titleSearchRelevance("dom\tdobry", "Dom dobry")).toBe(0);
		expect(titleSearchRelevance("dom!", "Dom")).toBe(0);
		expect(titleSearchRelevance("spider-man", "Spider-Man")).toBe(0);
		expect(titleSearchRelevance("spider-man", "Spider Man 2")).toBe(1);
	});

	test("ranks an exact diacritic-insensitive title above titles that merely start with it", () => {
		expect(titleSearchRelevance("zolc", "Żółć")).toBe(0);
		expect(titleSearchRelevance("zolc", "Żółć 2")).toBe(1);
		expect(titleSearchRelevance("zolc", "Zolcik")).toBe(2);
	});

	test("ranks a later whole word above an occurrence inside a word", () => {
		expect(titleSearchRelevance("dom", "Wielki dom")).toBe(3);
		expect(titleSearchRelevance("dom", "Niedomówienie")).toBe(4);
		expect(titleSearchRelevance("dom", "Bezdomny dom")).toBe(3);
	});

	test("keeps a digit as part of a word", () => {
		expect(titleSearchRelevance("dom", "Dom2")).toBe(2);
	});

	test("puts a title with no literal occurrence in the last tier", () => {
		expect(titleSearchRelevance("dom", "Matrix")).toBe(5);
	});

	test("ranks every candidate from one prepared needle", () => {
		const needle = prepareSearchNeedle("  Żółć! ");

		expect(titleSearchRelevancePrepared(needle, "Żółć 2")).toBe(1);
		expect(titleSearchRelevancePrepared(needle, "Zolcik")).toBe(2);
		expect(titleSearchRelevancePrepared(needle, "Matrix")).toBe(5);
	});
});

describe("extractYear", () => {
	test("reads the year a date starts with", () => {
		expect(extractYear("2020")).toBe(2020);
		expect(extractYear("2020-05-01")).toBe(2020);
		expect(extractYear("2020/05/01")).toBe(2020);
	});

	test("rejects missing, short and longer digit runs", () => {
		expect(extractYear(undefined)).toBeUndefined();
		expect(extractYear("")).toBeUndefined();
		expect(extractYear("202")).toBeUndefined();
		expect(extractYear("12345")).toBeUndefined();
		expect(extractYear("abcd")).toBeUndefined();
		expect(extractYear("0000")).toBeUndefined();
	});
});

test("pins Dice values for duplicated bigrams and the one-character fallback", () => {
	const aa: number[] = [];
	const aaa: number[] = [];
	const one: number[] = [];
	const other: number[] = [];
	writeBigramCodes("aa", aa);
	writeBigramCodes("aaa", aaa);
	writeBigramCodes("a", one);
	writeBigramCodes("b", other);

	expect(bigramDice(aa, aaa)).toBe(2 / 3);
	expect(bigramDice(one, one)).toBe(1);
	expect(bigramDice(one, other)).toBe(0);
});

test("matches the multiset Dice value over random, duplicate and empty titles", () => {
	const random = seededRandom(20261129);
	const alphabet = "abc -";
	const makeTitle = () => {
		const length = Math.floor(random() * 12);
		let value = "";
		for (let index = 0; index < length; index++) value += alphabet[Math.floor(random() * alphabet.length)];

		return value;
	};
	const pairs: Array<[string, string]> = [
		["", "ab"],
		["a", "a"],
		["a", "b"],
		["aa", "aaa"],
		...Array.from({ length: 300 }, () => [makeTitle(), makeTitle()] as [string, string]),
	];

	for (const [left, right] of pairs) {
		const codesA: number[] = [];
		const codesB: number[] = [];
		writeBigramCodes(left, codesA);
		writeBigramCodes(right, codesB);

		expect(bigramDice(codesA, codesB)).toBe(referenceBigramDice(codesA, codesB));
		expect(bigramDice(codesB, codesA)).toBe(referenceBigramDice(codesB, codesA));
	}
});

test("keeps the first candidate when two pre-scored candidates tie exactly", () => {
	const tie = (title: string) => ({ item: { title }, score: 0.75, titleScore: 1, yearScore: 0.5, popularityScore: 0 });
	const best = pickBestMatchFromScored([tie("First"), tie("Second")], 0.45);

	expect(best?.item.title).toBe("First");
});
