export const YEAR_FOLDER_PATTERN = /^(?:19|20)\d{2}(?:-(?:19|20)?\d{2})?$/;

export const YEAR_TITLE_PATTERN = /^(?:19|20)\d{2}$/;

/**
 * A season folder: `Season 3`, `Season.3`, `Season_3`, `Sezon 3`, `S3` (the
 * number captured) or `Specials` (season 0, no capture). The separators match
 * the rest of the parser. A directory named like a file marker (`S01E01`,
 * `S01x02`) is not a season folder: the number must be a complete run and must
 * not be followed by an `E`/`x` and another number. The season number is
 * capped at four digits, like the explicit `S` seasons in file names, so a
 * longer digit run is scene noise rather than an absurd season number.
 */
export const SEASON_FOLDER_PATTERN = /^(?:(?:Season|Sezon|S)[\s._-]*(\d{1,4})(?!\d)(?![\s._-]*[ex]\d)|Specials$)/i;

/** Provider names every installation recognises with or without a matching plugin loaded. */
export const CORE_PROVIDER_IDS = ["tmdb", "tvdb", "imdb", "anidb"] as const;

const tagPatterns = new Map<string, RegExp>();

/**
 * Last-call memo: callers pass a freshly built provider list per name, so the
 * normalized key below is recomputed on every call even though the vocabulary
 * only changes when a plugin loads. Element-wise identity of the raw list
 * implies the same normalized key, hence the same pattern.
 */
let lastPatternIds: readonly string[] | undefined;
let lastPattern: RegExp | undefined;

function escapeRegExp(value: string): string {
	return value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

/**
 * Provider id tags media managers append to names, e.g. `[tmdbid-329]`,
 * `{imdb-tt0107290}`, `(tvdbid=121361)` or `[anilistid-123]` for a provider a
 * plugin registered. The provider vocabulary is the runtime list, so a new
 * provider needs no pattern change.
 */
export function providerIdTagPattern(providerIds: readonly string[]): RegExp {
	if (
		lastPattern &&
		lastPatternIds &&
		lastPatternIds.length === providerIds.length &&
		lastPatternIds.every((id, index) => id === providerIds[index])
	) {
		return lastPattern;
	}

	const ids = [...new Set(providerIds.map((id) => id.trim().toLowerCase()).filter(Boolean))].toSorted(
		(left, right) => right.length - left.length,
	);
	const cacheKey = ids.join(",");
	const cached = tagPatterns.get(cacheKey);
	if (cached) {
		lastPatternIds = [...providerIds];
		lastPattern = cached;

		return cached;
	}

	const alternation = ids.length === 0 ? "(?!)" : ids.map((id) => escapeRegExp(id)).join("|");
	const pattern = new RegExp(String.raw`\s*[[{(]\s*(?<provider>${alternation})(?:id)?[\s:=-]*(?<id>[a-z0-9]+)\s*[\]})]`, "gi");
	if (tagPatterns.size >= 16) tagPatterns.clear();
	tagPatterns.set(cacheKey, pattern);
	lastPatternIds = [...providerIds];
	lastPattern = pattern;

	return pattern;
}

/** Removes provider id tags for the given vocabulary, leaving other bracketed text untouched. */
export function stripProviderIdTags(text: string, providerIds: readonly string[]): string {
	return text.replaceAll(providerIdTagPattern(providerIds), "");
}

export const TMDB_ID_PATTERN = /^\d+$/;

export const IMDB_ID_PATTERN = /^tt\d+$/i;

/** A standalone year token: not glued to other characters and not the tail of a `1999-2005` range. */
export const YEAR_TOKEN_PATTERN = /(?<=^|[\s._([])(?<year>(?:19|20)\d{2})(?=$|[\s._)\]-])/g;

/** A parenthesised or bracketed year such as `(1968)` — the conventional release-year spot. */
export const BRACKETED_YEAR_PATTERN = /[([](?:19|20)\d{2}[)\]]/;

/** Year-first movie names: `(1993) Jurassic Park` and `1993 - Jurassic Park`. */
export const LEADING_YEAR_PATTERN = /^(?:\((?<parenYear>(?:19|20)\d{2})\)|(?<dashYear>(?:19|20)\d{2})\s+-)\s*(?<title>.+)$/;

export const EPISODE_FILE_PATTERN =
	// The bare-number branch deliberately refuses `_` as its leading separator:
	// a `_001`-style suffix marks a duplicate/part of the same title, not an
	// episode (dot/space/hyphen separators still produce episodes). A range tail
	// must be unambiguous: a hyphen (`-E02`, `-02`) or an `E`-prefixed suffix
	// (`E02`, `.E02`, ` E02`), including the common `S01E01E02` spelling. A bare
	// dot/space plus digits is scene noise — `10bit`,
	// `12bit`, `5.1` and `2ch` are technical tags, not the end of an episode
	// range. The `(?!\d)` tail keeps `01-1080p` from reading as the range `01-10`.
	// The explicit `S` season allows four digits (`S012E03`, `S1000E01`);
	// bare-number and `NxN` seasons stay capped at two digits so a year such as
	// `Show.2024` stays a movie. Episodes allow four digits (`S01E1000`, One
	// Piece); a bare number reaches four digits only after an `E`/`EP`/`odcinek`
	// prefix or a dash (`One.Piece.E1000`, `One Piece - 1000`). The `(?!\d)` after
	// an episode refuses a five-digit run instead of truncating it.
	/(?:s(?<season>\d{1,4})e(?<episode>\d{1,4})(?!\d)(?:(?:-e?|[._ ]{1,2}e|e)(?<range_end>\d{1,3})(?!\d))?|(?<season_alt>\d{1,2})x(?<episode_alt>\d{1,2})(?:(?:-e?|[._ ]{1,2}e|e)(?<range_end_alt>\d{1,2})(?!\d))?|(?:^|[\s.-])(?:e|ep|odcinek)?[\s.-]*(?<episode_only>(?<=(?:^|[\s.-])(?:e|ep|odcinek)[\s.-]*|-[\s.-]*)\d{1,4}|\d{1,3})(?:(?:-e?|[._ ]{1,2}e|e)(?<range_end_only>\d{1,3})(?!\d))?(?:[\s._-]|$))/i;
