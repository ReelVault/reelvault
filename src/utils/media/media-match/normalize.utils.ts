import { type SystemResourcesService, systemResourcesService } from "@/config/system-resources.service";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { EDITION_NOISE } from "@/utils/release/release-tags.constants";

const DIACRITICS_PATTERN = /\p{M}/gu;

/** Strips Unicode combining marks (diacritics) from a string after NFD decomposition. */
export function stripDiacritics(value: string): string {
	return value.normalize("NFD").replaceAll(DIACRITICS_PATTERN, "");
}

export const WHITESPACE_COLLAPSE = /\s+/g;
export const LEADING_THE = /^the\s+/i;

// NFD decomposition misses ligatures and stroke letters (ß, æ, œ, ł, đ, ø) —
// they have no combining-mark form and must be mapped explicitly. Lower-case
// keys keep the map small; the replacement lower-cases before lookup.
const NON_DECOMPOSING_LETTER_REGEX = /[ßæœøłđðþıŋĳĸ]/gi;
const NON_DECOMPOSING_LETTER_MAP: Record<string, string> = {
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

function foldNonDecomposingLetters(value: string): string {
	return value.replaceAll(NON_DECOMPOSING_LETTER_REGEX, (character) => {
		const lower = character.toLowerCase();

		return NON_DECOMPOSING_LETTER_MAP[lower] ?? character;
	});
}
const TITLE_PUNCTUATION = /[.'".,:()[\]\-_/]+/g;

const NORMALIZE_FUZZY_CACHE_SIZE = 2048;
const NORMALIZE_FUZZY_CACHE_NAME = "normalize-fuzzy";
// Pure function, so a cached result is always the right result. Search ranks
// many titles per keystroke and the same titles recur across searches.
const normalizeFuzzyCache = new MemoryCache<string>({
	ttlMs: -1,
	maxSize: NORMALIZE_FUZZY_CACHE_SIZE,
	name: NORMALIZE_FUZZY_CACHE_NAME,
});

/** The lowercased value when every code unit is ASCII, else null. ASCII has no combining marks or foldable letters, so lowercasing is the whole fuzzy normalization. */
function asciiLowercase(value: string): string | null {
	let hasUppercase = false;
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code >= 128) return null;
		if (code >= 65 && code <= 90) hasUppercase = true;
	}

	return hasUppercase ? value.toLowerCase() : value;
}

/** Lowercases and folds diacritics/ligatures so titles compare across languages and spellings. */
export function normalizeForFuzzy(value: string): string {
	const cached = normalizeFuzzyCache.get(value);
	if (cached !== null) return cached;

	const ascii = asciiLowercase(value);
	if (ascii !== null) {
		normalizeFuzzyCache.set(value, ascii);

		return ascii;
	}

	// Strip first, fold second: a precomposed letter can decompose into a stroke
	// letter plus a mark (`ǿ` → `ø` + acute), and the stroke letter is only
	// foldable once the mark is gone. Folding first left `ø`, so the result was
	// not a canonical form and a second pass changed it.
	const normalized = foldNonDecomposingLetters(stripDiacritics(value.toLowerCase()));
	normalizeFuzzyCache.set(value, normalized);

	return normalized;
}

/** The words of a space-separated value, each once. */
export function splitToSet(value: string): Set<string> {
	const set = new Set<string>();
	let start = 0;
	for (let index = 0; index <= value.length; index++) {
		if (index === value.length || value.charCodeAt(index) === 32) {
			if (index > start) set.add(value.slice(start, index));

			start = index + 1;
		}
	}

	return set;
}

const ROMAN_NUMERALS: Record<string, string> = {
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

/**
 * Entries scale with installed RAM: 5,000 at 1 GiB, 10,000 from 2 GiB, and a
 * 4,000 floor when RAM is unknown. The 1 GiB tier still covers the 5k-title
 * set that thrashed a 2k bound; a miss only recomputes a pure normalization.
 */
export function normalizeTitleCacheMaxSize(resources: Pick<SystemResourcesService, "getRamScaled">): number {
	return resources.getRamScaled(5_000, 4_000, 10_000);
}

// Bounded cache keyed by the raw title: provider results repeat heavily across searches,
// and a library scan normalizes every title it sees.
const normalizeTitleCache = new MemoryCache<string>({
	ttlMs: -1,
	maxSize: normalizeTitleCacheMaxSize(systemResourcesService),
	name: "normalize-title",
});

/** Whether the token `value[start..end)` equals `word`, ignoring ASCII case. */
function tokenEqualsWord(value: string, start: number, end: number, word: string): boolean {
	if (end - start !== word.length) return false;
	for (let index = start; index < end; index++) {
		let code = value.charCodeAt(index);
		if (code >= 65 && code <= 90) code += 32;
		if (code !== word.charCodeAt(index - start)) return false;
	}

	return true;
}

/** Whether the token is a roman numeral the full pipeline would rewrite to digits (codes below are for `i`, `v`, `x`). */
function isRomanToken(value: string, start: number, end: number): boolean {
	const firstCode = value.charCodeAt(start);
	const first = firstCode >= 65 && firstCode <= 90 ? firstCode + 32 : firstCode;
	switch (end - start) {
		case 1:
			return first === 105 || first === 118 || first === 120;
		case 2: {
			const secondCode = value.charCodeAt(start + 1);
			const second = secondCode >= 65 && secondCode <= 90 ? secondCode + 32 : secondCode;
			return (
				(first === 105 && second === 105) ||
				(first === 105 && second === 118) ||
				(first === 118 && second === 105) ||
				(first === 105 && second === 120)
			);
		}
		case 3:
			return tokenEqualsWord(value, start, end, "iii") || tokenEqualsWord(value, start, end, "vii");
		case 4:
			return tokenEqualsWord(value, start, end, "viii");
		default:
			return false;
	}
}

/** Edition-noise tokens that match on their own, dispatched by length. */
function isStandaloneEditionToken(value: string, start: number, end: number): boolean {
	switch (end - start) {
		case 4:
			return tokenEqualsWord(value, start, end, "imax");
		case 5:
			return tokenEqualsWord(value, start, end, "uncut");
		case 7:
			return tokenEqualsWord(value, start, end, "unrated");
		case 8:
			return tokenEqualsWord(value, start, end, "extended");
		case 10:
			return tokenEqualsWord(value, start, end, "theatrical") || tokenEqualsWord(value, start, end, "remastered");
		default:
			return false;
	}
}

/** Openers whose edition-noise match needs a following `cut`/`edition` token, dispatched by length. */
function editionFollowUpToken(value: string, start: number, end: number): "cut" | "edition" | null {
	switch (end - start) {
		case 5:
			return tokenEqualsWord(value, start, end, "final") ? "cut" : null;
		case 7:
			return tokenEqualsWord(value, start, end, "special") ? "edition" : null;
		case 8:
			if (tokenEqualsWord(value, start, end, "director") || tokenEqualsWord(value, start, end, "ultimate")) return "cut";

			return null;
		case 9:
			return tokenEqualsWord(value, start, end, "directors") ? "cut" : null;
		default:
			return null;
	}
}

/**
 * The follow-up the next token must avoid, or "disqualify" when this token alone
 * (leading "the", a completed edition phrase, a roman numeral, standalone edition
 * noise) sends the title to the full pipeline.
 */
function nextEditionFollowUp(
	value: string,
	start: number,
	end: number,
	followUp: "cut" | "edition" | null,
	isLeadingToken: boolean,
): "disqualify" | "cut" | "edition" | null {
	if (isLeadingToken && tokenEqualsWord(value, start, end, "the")) return "disqualify";
	if (followUp === "cut" && tokenEqualsWord(value, start, end, "cut")) return "disqualify";
	if (followUp === "edition" && tokenEqualsWord(value, start, end, "edition")) return "disqualify";
	if (isRomanToken(value, start, end)) return "disqualify";
	if (isStandaloneEditionToken(value, start, end)) return "disqualify";

	return editionFollowUpToken(value, start, end);
}

/** Whether the code is an ASCII lowercase letter or a digit. */
function isAsciiLowerOrDigit(code: number): boolean {
	return (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
}

/**
 * The normalized title when the full pipeline would only lowercase `value`, else null.
 * Eligible titles are ASCII letters/digits joined by single spaces, with no leading
 * "the" (unless it is the whole title), no roman-numeral token and no edition-noise
 * match — punctuation, other whitespace and symbols all fall back to the full path.
 */
function tryAsciiNormalizeTitle(value: string): string | null {
	const length = value.length;
	if (length === 0) return "";
	let hasUppercase = false;
	let tokenStart = 0;
	let editionFollowUp: "cut" | "edition" | null = null;

	for (let index = 0; index <= length; index++) {
		const atEnd = index === length;
		const code = atEnd ? 32 : value.charCodeAt(index);
		if (code === 32) {
			if (index === tokenStart) return null;
			const followUp = nextEditionFollowUp(value, tokenStart, index, editionFollowUp, !atEnd && tokenStart === 0);
			if (followUp === "disqualify") return null;
			editionFollowUp = followUp;
			tokenStart = index + 1;
			continue;
		}
		if (code >= 65 && code <= 90) {
			hasUppercase = true;
			continue;
		}
		if (isAsciiLowerOrDigit(code)) continue;

		return null;
	}

	return hasUppercase ? value.toLowerCase() : value;
}

/** Strips diacritics, punctuation, edition tags, a leading "the", and normalizes roman numerals so titles compare fairly across languages/formats. */
export function normalizeTitle(value: string): string {
	const cached = normalizeTitleCache.get(value);
	if (cached !== null) return cached;

	const ascii = tryAsciiNormalizeTitle(value);
	if (ascii !== null) {
		normalizeTitleCache.set(value, ascii);

		return ascii;
	}

	const withoutDiacritics = normalizeForFuzzy(value);
	const withoutEdition = withoutDiacritics.replace(EDITION_NOISE, " ");
	const withoutPunctuation = withoutEdition.replaceAll(TITLE_PUNCTUATION, " ").replaceAll(WHITESPACE_COLLAPSE, " ").trim();
	const withoutLeadingThe = withoutPunctuation.replace(LEADING_THE, "");
	const normalized = withoutLeadingThe
		.split(" ")
		.map((word) => ROMAN_NUMERALS[word] ?? word)
		.join(" ");

	normalizeTitleCache.set(value, normalized);

	return normalized;
}

/** The year a date text starts with (`2020`, `2020-05-01`); a longer digit run (`12345`) is no year. */
export function extractYear(date: string | undefined): number | undefined {
	if (date === undefined || date.length < 4) return undefined;
	const thousands = date.charCodeAt(0) - 48;
	const hundreds = date.charCodeAt(1) - 48;
	const tens = date.charCodeAt(2) - 48;
	const ones = date.charCodeAt(3) - 48;
	if (thousands < 0 || thousands > 9 || hundreds < 0 || hundreds > 9 || tens < 0 || tens > 9 || ones < 0 || ones > 9) return undefined;
	if (date.length > 4) {
		const fifth = date.charCodeAt(4) - 48;
		if (fifth >= 0 && fifth <= 9) return undefined;
	}
	const year = thousands * 1000 + hundreds * 100 + tens * 10 + ones;

	return year > 0 ? year : undefined;
}

/**
 * Release year from an ISO date, with an optional plausible-year floor. Sidecar
 * snapshots keep any positive year; recommendations reject dates on or before
 * 1800 so a typo cannot skew the era preference.
 */
export function releaseYear(date: string | null | undefined, options: { minYear?: number } = {}): number | undefined {
	if (!date) return undefined;
	const year = extractYear(date.slice(0, 4));

	return year !== undefined && year >= (options.minYear ?? 1) ? year : undefined;
}

/** Release years this far apart still name the same title; a file's year may be off by one. */
export const YEAR_TOLERANCE = 1;

/** Whether two release years are further apart than `YEAR_TOLERANCE`. */
export function exceedsYearTolerance(left: number, right: number): boolean {
	return Math.abs(left - right) > YEAR_TOLERANCE;
}
