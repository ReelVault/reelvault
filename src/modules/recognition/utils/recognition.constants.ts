export const YEAR_FOLDER_PATTERN = /^(?:19|20)\d{2}(?:-(?:19|20)?\d{2})?$/;

export const YEAR_TITLE_PATTERN = /^(?:19|20)\d{2}$/;

/** A season folder: `Season 3`, `Sezon 3`, `S3` (the number captured) or `Specials` (season 0, no capture). */
export const SEASON_FOLDER_PATTERN = /^(?:(?:Season|Sezon|S)\s*(\d+)|Specials$)/i;

/**
 * Provider id tags media managers append to names, e.g. `[tmdbid-329]`, `{imdb-tt0107290}`, `(tvdbid=121361)`.
 * One source for both patterns: the strip pattern removes every tag, the capture pattern reads its `provider` and `id`.
 */
const PROVIDER_ID_TAG_SOURCE = String.raw`\s*[[{(]\s*(?<provider>tmdb|tvdb|imdb|anidb)(?:id)?[\s:=-]*(?<id>[a-z0-9]+)\s*[\]})]`;

export const PROVIDER_ID_TAG_PATTERN = new RegExp(PROVIDER_ID_TAG_SOURCE, "gi");

/** The provider and id a tag carries: `[tmdbid-329]` → tmdb / 329, `{imdb-tt0107290}` → imdb / tt0107290. */
export const PROVIDER_ID_TAG_CAPTURE_PATTERN = new RegExp(PROVIDER_ID_TAG_SOURCE, "gi");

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
	// episode (dot/space/hyphen separators still produce episodes). The `(?!\d)`
	// range tail keeps `01-1080p` from reading as the range `01-10`. The explicit
	// `S` season allows four digits (`S012E03`, `S1000E01`); bare-number and `NxN`
	// seasons stay capped at two digits so a year such as `Show.2024` stays a
	// movie. Episodes allow four digits (`S01E1000`, One Piece); a bare number
	// reaches four digits only after an `E`/`EP`/`odcinek` prefix or a dash
	// (`One.Piece.E1000`, `One Piece - 1000`). The `(?!\d)` after an episode
	// refuses a five-digit run instead of truncating it.
	/(?:s(?<season>\d{1,4})e(?<episode>\d{1,4})(?!\d)(?:[-_. ]{1,2}e?(?<range_end>\d{1,3})(?!\d))?|(?<season_alt>\d{1,2})x(?<episode_alt>\d{1,2})(?:[-_. ]{1,2}e?(?<range_end_alt>\d{1,2})(?!\d))?|(?:^|[\s.-])(?:e|ep|odcinek)?[\s.-]*(?<episode_only>(?<=(?:^|[\s.-])(?:e|ep|odcinek)[\s.-]*|-[\s.-]*)\d{1,4}|\d{1,3})(?:[-_. ]{1,2}e?(?<range_end_only>\d{1,3})(?!\d))?(?:[\s._-]|$))/i;
