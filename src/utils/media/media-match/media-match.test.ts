import { describe, expect, test } from "bun:test";

import { SystemResourcesService } from "@/config/system-resources.service";

import { budgetsFromMemory } from "../../../../tests/helpers/budgets.helper";
import { checkProperty, custom, stringOf } from "../../../../tests/helpers/property.helper";
import { seededRandom } from "../../../../tests/helpers/random.helper";
import { bigramDice, writeBigramCodes } from "./bigram.utils";
import {
	boundedLevenshtein,
	fuzzyTitleDistance,
	fuzzyTitleDistancePrepared,
	type PreparedFuzzyQuery,
	prepareFuzzyQuery,
} from "./fuzzy.matcher";
import { extractYear, normalizeForFuzzy, normalizeTitle, WHITESPACE_COLLAPSE } from "./normalize.utils";
import { generateQueryVariants } from "./query-variants.utils";
import { pickBestMatch, pickBestMatchFromScored, rankCandidates } from "./ranking.utils";
import { isSequelMismatch, preparedTitleCacheMaxSize, prepareTitleCached, scoreCandidate } from "./score.matcher";
import {
	normalizeSearchText,
	normalizeSearchTextCacheMaxSize,
	prepareSearchNeedle,
	titlePrefixPatterns,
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

test("halves the prepared-title cache at 1 GiB and floors it when RAM is unknown", () => {
	expect(budgetsFromMemory(preparedTitleCacheMaxSize, [1, 2, 32])).toEqual([1_024, 2_048, 2_048]);
	expect(preparedTitleCacheMaxSize(new SystemResourcesService({ totalMemoryKiB: () => undefined }))).toBe(1_024);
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

/** The split-token implementation the range scan replaced — the distance it must reproduce. */
function referenceFuzzyTitleDistancePrepared(prepared: PreparedFuzzyQuery, title: string): number | null {
	if (!prepared.query) return null;

	const words = normalizeForFuzzy(title).split(WHITESPACE_COLLAPSE).filter(Boolean);
	let best: number | null = null;
	for (const word of words) {
		if (word === prepared.query) return 0;

		if (word.includes(prepared.query) || prepared.query.includes(word)) {
			const gap = Math.abs(word.length - prepared.query.length);
			if (gap <= prepared.maxDistance && (best === null || gap < best)) best = gap;

			continue;
		}

		const distance = boundedLevenshtein(prepared.query, word, prepared.maxDistance);
		if (distance !== null && (best === null || distance < best)) best = distance;
	}

	return best;
}

test("keeps the reference distance on edge-case and generated titles", () => {
	const titles = [
		"",
		" ",
		"   \t\n  ",
		"!!! ??? ...",
		"a",
		"a  b   c",
		"  leading and trailing  ",
		"\tTabbed\nNewline\r\nMixed",
		"a\u00a0b c",
		"a\u3000b",
		"\ufeffbomword next",
		"Warsaw Pact: Legacy",
		"Spider-Man Far From Home",
		"Żółć żeberka",
		"한국 영화 제목 테스트",
		"😀😀 movie night 🎬",
		"Æon Flux Straße",
		"12345 678",
		"The The The",
		"x".repeat(10_000),
		Array.from({ length: 2000 }, (_, index) => `tok${index}`).join(" "),
	];
	const queries = ["", "a", "!!!", "war", "warsaw", "x", "żółć", "한국", "😀", "movie", "tok1999", "tok", "a b", "the", "legacy", "straße"];
	for (const title of titles) {
		for (const query of queries) {
			for (const maxDistance of [0, 1, 2, 4, 7]) {
				const prepared = prepareFuzzyQuery(query, maxDistance);

				expect(fuzzyTitleDistancePrepared(prepared, title)).toBe(referenceFuzzyTitleDistancePrepared(prepared, title));
			}
		}
	}

	const random = seededRandom(20261212);
	const alphabet = "abcxyz019 -. \t\u00a0\u3000żółć";
	const generated = () => {
		const length = Math.floor(random() * 24);
		let value = "";
		for (let index = 0; index < length; index++) value += alphabet[Math.floor(random() * alphabet.length)];
		return value;
	};
	for (let index = 0; index < 300; index++) {
		const prepared = prepareFuzzyQuery(generated(), Math.floor(random() * 6));
		const title = generated();

		expect(fuzzyTitleDistancePrepared(prepared, title)).toBe(referenceFuzzyTitleDistancePrepared(prepared, title));
	}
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

	test("halves its cache at 1 GiB and floors it when RAM is unknown", () => {
		expect(budgetsFromMemory(normalizeSearchTextCacheMaxSize, [1, 2, 32])).toEqual([5_000, 10_000, 10_000]);
		expect(normalizeSearchTextCacheMaxSize(new SystemResourcesService({ totalMemoryKiB: () => undefined }))).toBe(4_000);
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

/** The previous tier loop, kept as the oracle the optimized scoring must reproduce. */
function referenceTitleSearchRelevance(needle: string, title: string): number {
	const haystack = normalizeForFuzzy(title)
		.replaceAll(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
	if (!needle) return 5;
	if (haystack === needle) return 0;

	let best = 5;
	let from = 0;
	for (let index = haystack.indexOf(needle, from); index !== -1; index = haystack.indexOf(needle, from)) {
		let tier: number;
		if (index === 0) {
			tier = haystack.startsWith(`${needle} `) ? 1 : 2;
		} else {
			tier = haystack.at(index - 1) === " " ? 3 : 4;
		}

		if (tier < best) best = tier;
		if (best === 1) return 1;
		from = index + 1;
	}

	return best;
}

describe("titleSearchRelevance", () => {
	const relevance = (term: string, title: string): number => titleSearchRelevancePrepared(prepareSearchNeedle(term), title);

	test("matches a title across query whitespace and punctuation", () => {
		expect(relevance("dom  dobry", "Dom dobry")).toBe(0);
		expect(relevance("dom\tdobry", "Dom dobry")).toBe(0);
		expect(relevance("dom!", "Dom")).toBe(0);
		expect(relevance("spider-man", "Spider-Man")).toBe(0);
		expect(relevance("spider-man", "Spider Man 2")).toBe(1);
	});

	test("ranks an exact diacritic-insensitive title above titles that merely start with it", () => {
		expect(relevance("zolc", "Żółć")).toBe(0);
		expect(relevance("zolc", "Żółć 2")).toBe(1);
		expect(relevance("zolc", "Zolcik")).toBe(2);
	});

	test("ranks a later whole word above an occurrence inside a word", () => {
		expect(relevance("dom", "Wielki dom")).toBe(3);
		expect(relevance("dom", "Niedomówienie")).toBe(4);
		expect(relevance("dom", "Bezdomny dom")).toBe(3);
	});

	test("keeps a digit as part of a word", () => {
		expect(relevance("dom", "Dom2")).toBe(2);
	});

	test("puts a title with no literal occurrence in the last tier", () => {
		expect(relevance("dom", "Matrix")).toBe(5);
	});

	test("ranks every candidate from one prepared needle", () => {
		const needle = prepareSearchNeedle("  Żółć! ");

		expect(titleSearchRelevancePrepared(needle, "Żółć 2")).toBe(1);
		expect(titleSearchRelevancePrepared(needle, "Zolcik")).toBe(2);
		expect(titleSearchRelevancePrepared(needle, "Matrix")).toBe(5);
	});

	test("reproduces the previous tiers across catalog titles and derived queries", () => {
		const titles = [
			"#Jestem M. Misfit",
			"'Ohana: Najcenniejszy skarb",
			"...Gdziekolwiek jesteś, panie prezydencie...",
			"10 000 lat przed naszą erą",
			"101 dalmatyńczyków",
			"100 dni do matury",
			"1000 Lat po Ziemi",
			"Żółć",
			"Żółć 2",
			"Zolcik",
			"Łódź",
			"Dom dobry",
			"Wielki dom",
			"Niedomówienie",
			"Bezdomny dom",
			"Dom2",
			"Matrix",
			"The Dark Knight",
			"Spider-Man",
			"Spider Man 2",
			"Star Wars",
			"Stardust Memories",
			"A Star Is Born",
			"The Star Chamber",
			"Dark Star Rising",
			"Superstar Cop",
			"Finding ʻOhana",
			"Straße Æon",
			"the the the",
			"aaaa aaaa",
			"",
			"!!!",
			"  leading and  trailing  ",
			"Wielki dom ".repeat(40).trim(),
		];
		const queries = new Set<string>(["", "!!!", "   ", "the", "dom!", "zzzzqq"]);
		for (const title of titles) {
			const words = normalizeSearchText(title).split(" ").filter(Boolean);
			const first = words[0] ?? "";
			queries.add(first);
			queries.add(first.slice(0, -1));
			queries.add((words[1] ?? first).slice(0, 3));
			queries.add(words.slice(0, 2).join(" "));
			queries.add(title.toUpperCase());
			queries.add(normalizeSearchText(title));
		}

		for (const term of queries) {
			const needle = prepareSearchNeedle(term);
			for (const title of titles) {
				expect(titleSearchRelevancePrepared(needle, title)).toBe(referenceTitleSearchRelevance(needle, title));
			}
		}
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

test("scores identical Hangul, emoji and mixed titles as fully matching", () => {
	const diceOf = (left: string, right: string): number => {
		const codesA: number[] = [];
		const codesB: number[] = [];
		writeBigramCodes(left, codesA);
		writeBigramCodes(right, codesB);

		return bigramDice(codesA, codesB);
	};

	expect(diceOf("한국 영화 제목 테스트", "한국 영화 제목 테스트")).toBe(1);
	expect(diceOf("😀😀 movie night", "😀😀 movie night")).toBe(1);
	expect(diceOf("한국 😀 movie 제목", "한국 😀 movie 제목")).toBe(1);
	// Only the (국, a)/(국, b) pair differs, so one of two bigrams matches.
	expect(diceOf("한국 a", "한국 b")).toBe(0.5);
	// ASCII regression pin: the shifted encoding must not move ASCII scores.
	expect(diceOf("benchmark odyssey", "benchmark oddyssey")).toBe(30 / 31);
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

/** Plain full-matrix Levenshtein, the value the banded implementation must reproduce. */
function referenceLevenshtein(source: string, target: string): number {
	let previous = Array.from({ length: target.length + 1 }, (_, index) => index);
	for (let sourceIndex = 1; sourceIndex <= source.length; sourceIndex++) {
		const current = [sourceIndex];
		for (let targetIndex = 1; targetIndex <= target.length; targetIndex++) {
			current[targetIndex] = Math.min(
				(previous[targetIndex] ?? 0) + 1,
				(current[targetIndex - 1] ?? 0) + 1,
				(previous[targetIndex - 1] ?? 0) + (source.charCodeAt(sourceIndex - 1) === target.charCodeAt(targetIndex - 1) ? 0 : 1),
			);
		}
		previous = current;
	}

	return previous[target.length] ?? 0;
}

test("boundedLevenshtein is the exact distance when within the cap and null beyond it", () => {
	const text = stringOf("abcde ", { maxLength: 9 });
	checkProperty(
		custom((random) => ({
			source: text.generate(random),
			target: text.generate(random),
			maxDistance: Math.floor(random() * 6),
		})),
		({ source, target, maxDistance }) => {
			const exact = referenceLevenshtein(source, target);
			const expected = exact <= maxDistance ? exact : null;

			expect(boundedLevenshtein(source, target, maxDistance)).toBe(expected);
			expect(boundedLevenshtein(target, source, maxDistance)).toBe(expected);
		},
		{ runs: 500, seed: 0x4c45564e },
	);
});

const SEARCH_RELEVANCE_WORDS = ["dom", "domino", "matrix", "żółć", "spider man", "2", "the"];
const SEARCH_RELEVANCE_TEXT = stringOf("abdom xyzżółć2-", { maxLength: 12 });
const PREFIX_GLOB_PATTERN = /^[\p{L}\p{N} ]*\*$/u;

describe("search relevance properties", () => {
	test("an exact normalized title is the best tier and nothing else shares it", () => {
		checkProperty(
			custom((random) => {
				const needle = SEARCH_RELEVANCE_WORDS[Math.floor(random() * SEARCH_RELEVANCE_WORDS.length)] ?? "dom";
				const other = SEARCH_RELEVANCE_TEXT.generate(random);

				return { needle, other };
			}),
			({ needle, other }) => {
				expect(titleSearchRelevancePrepared(prepareSearchNeedle(needle), needle)).toBe(0);
				if (normalizeSearchText(other) !== needle)
					expect(titleSearchRelevancePrepared(prepareSearchNeedle(needle), other)).toBeGreaterThan(0);
			},
			{ runs: 300, seed: 0x52454c45 },
		);
	});

	test("a title starting with the term never ranks worse than one containing it later", () => {
		checkProperty(
			custom((random) => {
				const needle = SEARCH_RELEVANCE_WORDS[Math.floor(random() * SEARCH_RELEVANCE_WORDS.length)] ?? "dom";
				const suffix = SEARCH_RELEVANCE_TEXT.generate(random);
				const prefix = SEARCH_RELEVANCE_TEXT.generate(random);

				return { needle, starts: `${needle} ${suffix}`, contains: `${prefix} ${needle} ${suffix}` };
			}),
			({ needle, starts, contains }) => {
				const prepared = prepareSearchNeedle(needle);
				const startsRank = titleSearchRelevancePrepared(prepared, starts);
				const containsRank = titleSearchRelevancePrepared(prepared, contains);

				expect(startsRank).toBeLessThanOrEqual(containsRank);
			},
			{ runs: 300, seed: 0x50524546 },
		);
	});

	test("every generated GLOB pattern is one trailing-star prefix with no other metacharacter", () => {
		checkProperty(
			custom(
				(random) =>
					`${SEARCH_RELEVANCE_WORDS[Math.floor(random() * SEARCH_RELEVANCE_WORDS.length)] ?? "dom"}${SEARCH_RELEVANCE_TEXT.generate(random)}`,
			),
			(term) => {
				const patterns = titlePrefixPatterns(term);
				const normalized = normalizeSearchText(term);

				expect(patterns).toContain(`${normalized}*`);
				for (const pattern of patterns) expect(pattern).toMatch(PREFIX_GLOB_PATTERN);
			},
			{ runs: 300, seed: 0x474c4f42 },
		);
	});
});
