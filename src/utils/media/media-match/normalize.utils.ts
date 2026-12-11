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

/** Lowercases and folds diacritics/ligatures so titles compare across languages and spellings. */
export function normalizeForFuzzy(value: string): string {
	const cached = normalizeFuzzyCache.get(value);
	if (cached !== null) return cached;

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

// Bounded cache keyed by the raw title: provider results repeat heavily across searches.
// Bounded cache keyed by the raw title: provider results repeat heavily across searches,
// and a library scan normalizes every title it sees (a 2k bound thrashed on a 5k-title set).
const normalizeTitleCache = new MemoryCache<string>({ ttlMs: -1, maxSize: 10_000, name: "normalize-title" });

/** Strips diacritics, punctuation, edition tags, a leading "the", and normalizes roman numerals so titles compare fairly across languages/formats. */
export function normalizeTitle(value: string): string {
	const cached = normalizeTitleCache.get(value);
	if (cached !== null) return cached;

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
const YEAR_PREFIX_REGEX = /^(\d{4})(?!\d)/;

export function extractYear(date: string | undefined): number | undefined {
	const year = Number(YEAR_PREFIX_REGEX.exec(date ?? "")?.[1]);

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
