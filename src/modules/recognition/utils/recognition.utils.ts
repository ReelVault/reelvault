import type { MediaIdentity } from "@reelvault/sdk/common";

import { type SystemResourcesService, systemResourcesService } from "@/config/system-resources.service";
import type { RecognitionResult } from "@/modules/recognition/recognition.types";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { RESOLUTION_NOISE, SCENE_NOISE } from "@/utils/release/release-tags.constants";

import {
	BRACKETED_YEAR_PATTERN,
	CORE_PROVIDER_IDS,
	EPISODE_FILE_PATTERN,
	IMDB_ID_PATTERN,
	LEADING_YEAR_PATTERN,
	providerIdTagPattern,
	SEASON_FOLDER_PATTERN,
	stripProviderIdTags,
	TMDB_ID_PATTERN,
	YEAR_FOLDER_PATTERN,
	YEAR_TITLE_PATTERN,
	YEAR_TOKEN_PATTERN,
} from "./recognition.constants";

const EXT_PATTERN = /\.(?:mkv|mp4|avi|mov|wmv|flv|webm|m4v|ts|m2ts|vob|ogv|divx|mpg|mpeg|iso|nfo|srt|sub|ass)$/i;
// `episodeMarker` captures the SxxExx / NxN marker with its optional range tail;
// the numbers themselves are parsed by `extractSeasonEpisode`.
const SERIES_PATTERN =
	/^(?:(?<title>.+?)(?:[\s._(-]+)(?:(?<year>(?:19|20)\d{2})(?:-(?:19|20)?\d{2})?)?(?:\))?(?:[\s._(-]+)?)?(?<episodeMarker>(?:s\d{1,4}e\d{1,4}(?!\d)|\d{1,2}x\d{1,2})(?:(?:-e?|[._ ]{1,2}e|e)\d{1,3}(?!\d))?)/i;
const DOT_UNDERSCORE_PATTERN = /[._]/g;
const WHITESPACE_PATTERN = /\s+/g;
/** Separators and an opening bracket left dangling in front of the year that was cut off. */
const TITLE_TAIL_PATTERN = /[\s._([-]+$/;
/** A bare episode marker word (`Episode`, `EP`, `odcinek`, `E`) left at the end of the title prefix before a bare episode number. */
const EPISODE_MARKER_WORD_TAIL_PATTERN = /(?:^|\s+)(?:episode|odcinek|ep|e)$/i;
/** A provider tag opens with one of these brackets; without one the strip cannot match. */
const PROVIDER_TAG_OPEN_PATTERN = /[[{(]/;
/**
 * Superset of `SERIES_PATTERN`'s episode marker (`s\d+e\d+` contains `s\d`,
 * `\d+x\d+` contains `\dx\d`): names without it skip the anchored series scan.
 */
const SERIES_MARKER_PREFILTER = /(?:s\d|\dx\d)/i;

function cleanTitle(str: string): string {
	return str.replaceAll(DOT_UNDERSCORE_PATTERN, " ").replaceAll(WHITESPACE_PATTERN, " ").trim();
}

/**
 * Memoized: a season folder re-parses the same show/folder names once per
 * episode file (up to 4 regex passes per file). Cache holds the parsed result;
 * callers get a shallow copy so they can never mutate the cached entry.
 */
const NO_MATCH = Symbol("NO_MATCH");

/** Entries scale with installed RAM: 5,000 at 1 GiB, 10,000 from 2 GiB, 4,000 when RAM is unknown. */
export function parseFileNameCacheMaxSize(resources: Pick<SystemResourcesService, "getRamScaled">): number {
	return resources.getRamScaled(5_000, 4_000, 10_000);
}

const parseCache = new MemoryCache<MediaIdentity | typeof NO_MATCH>({
	ttlMs: -1,
	maxSize: parseFileNameCacheMaxSize(systemResourcesService),
	name: "parse",
});

let providerIdSource: () => readonly string[] = () => CORE_PROVIDER_IDS;

/** The composition root points this at the live provider registry; tests and pure callers use the core names. */
export function registerProviderIdSource(source: () => readonly string[]): void {
	providerIdSource = source;
}

function currentProviderIds(): readonly string[] {
	return [...CORE_PROVIDER_IDS, ...providerIdSource()];
}

/** Strips tags for the current runtime vocabulary (the scanner and admin split use this). */
export function stripKnownProviderIdTags(text: string): string {
	return stripProviderIdTags(text, currentProviderIds());
}

/**
 * The sorted provider vocabulary as one cache-key segment. The vocabulary is
 * fixed between plugin loads, so comparing it element-wise keeps the sort and
 * join out of every parsed file name.
 */
let cachedVocabularyIds: readonly string[] | undefined;
let cachedVocabularyKey = "";
function providerVocabularyKey(providerIds: readonly string[]): string {
	if (
		cachedVocabularyIds &&
		cachedVocabularyIds.length === providerIds.length &&
		cachedVocabularyIds.every((id, index) => id === providerIds[index])
	) {
		return cachedVocabularyKey;
	}
	cachedVocabularyIds = [...providerIds];
	cachedVocabularyKey = providerIds.toSorted().join(",");

	return cachedVocabularyKey;
}

export function parseFileName(fileName: string, providerIds: readonly string[] = currentProviderIds()): MediaIdentity | null {
	// Plugin providers come and go, so the cache key includes the vocabulary it was parsed with.
	const cacheKey = `${providerVocabularyKey(providerIds)}\u0000${fileName}`;
	const cached = parseCache.get(cacheKey);
	if (cached !== null) {
		return cached === NO_MATCH ? null : { ...cached };
	}

	const parsed = parseFileNameUncached(fileName, providerIds);
	parseCache.set(cacheKey, parsed ?? NO_MATCH);

	return parsed ? { ...parsed } : null;
}

function parseFileNameUncached(fileName: string, providerIds: readonly string[]): MediaIdentity | null {
	let nameWithoutExt = fileName.replace(EXT_PATTERN, "");
	if (PROVIDER_TAG_OPEN_PATTERN.test(nameWithoutExt)) {
		nameWithoutExt = stripProviderIdTags(nameWithoutExt, providerIds);
	}

	// 1. Series marker (SxxExx / NxN): title/year come from the anchored
	// pattern, the season/episode numbers from the shared extractor.
	if (SERIES_MARKER_PREFILTER.test(nameWithoutExt)) {
		const episode = parseEpisodeWithMarker(nameWithoutExt);
		if (episode) return episode;
	}

	// 2. If no season was found, look for a movie with a year
	const { identity: movie, head } = parseMovieWithYear(nameWithoutExt);
	if (movie) return movie;

	// 3. Fallback — no year and no season pattern in the name: strip scene noise and treat the rest as the title
	const strippedHead = head?.trim() ?? "";
	const title = cleanTitle(strippedHead === "" ? nameWithoutExt : strippedHead);
	if (!title) return null;

	return {
		title,
		type: "movie",
		year: undefined,
	};
}

/** Episode identity when the name carries an SxxExx / NxN marker, else `null`. */
function parseEpisodeWithMarker(nameWithoutExt: string): MediaIdentity | null {
	const seriesMatch = SERIES_PATTERN.exec(nameWithoutExt);
	if (!seriesMatch?.groups) return null;

	const { title, year, episodeMarker } = seriesMatch.groups;
	const { season, episode, episodeEnd } = extractSeasonEpisode(episodeMarker ?? "");
	if (episode === undefined) return null;

	const cleanedTitle = cleanTitle((title ?? nameWithoutExt).replace(RESOLUTION_NOISE, ""));
	if (!cleanedTitle) return null;

	return {
		title: cleanedTitle,
		type: "episode",
		season,
		episode,
		...(episodeEnd === undefined ? {} : { episodeEnd }),
		year: year ? Number.parseInt(year, 10) : undefined,
	};
}

/**
 * Movie names that carry a year: `Title (YYYY) ...` / `Title.YYYY.1080p...` (the LAST year before
 * the scene noise wins, so "Blade Runner 2049 (2017)" is the 2017 film) and year-first names such as
 * `(1993) Title` / `1993 - Title`. `head` is the scene-noise-stripped name, returned so the no-year
 * fallback reuses it instead of stripping twice; `undefined` when the leading-year branch returned
 * before any stripping was needed.
 */
function parseMovieWithYear(name: string): { identity: MediaIdentity | null; head: string | undefined } {
	const leading = name.match(LEADING_YEAR_PATTERN)?.groups;
	const leadingTitle = leading?.title?.replace(SCENE_NOISE, "");
	if (leading && leadingTitle && !BRACKETED_YEAR_PATTERN.test(leadingTitle)) {
		const title = cleanTitle(leadingTitle);
		if (title) {
			return {
				identity: { title, type: "movie", year: Number.parseInt(leading.parenYear ?? leading.dashYear ?? "", 10) },
				head: undefined,
			};
		}
	}

	const head = name.replace(SCENE_NOISE, "");
	let lastYear: RegExpExecArray | undefined;
	YEAR_TOKEN_PATTERN.lastIndex = 0;
	let match = YEAR_TOKEN_PATTERN.exec(head);
	while (match !== null) {
		lastYear = match;
		match = YEAR_TOKEN_PATTERN.exec(head);
	}

	if (lastYear?.index === undefined || !lastYear.groups?.year) return { identity: null, head };

	const title = cleanTitle(head.slice(0, lastYear.index).replace(TITLE_TAIL_PATTERN, ""));
	if (!title) return { identity: null, head };

	return { identity: { title, type: "movie", year: Number.parseInt(lastYear.groups.year, 10) }, head };
}

/** Entries scale with installed RAM: 5,000 at 1 GiB, 10,000 from 2 GiB, 4,000 when RAM is unknown. */
export function extractSeasonEpisodeCacheMaxSize(resources: Pick<SystemResourcesService, "getRamScaled">): number {
	return resources.getRamScaled(5_000, 4_000, 10_000);
}

/**
 * Season/episode numbers extracted straight from a file name via
 * `EPISODE_FILE_PATTERN` — the single number parser, used by `parseFileName`
 * (on the matched marker tail) and as the fallback both series strategies use
 * when `parseFileName` found no SxxExx marker. Covers every named group.
 *
 * Memoized: both series strategies run this on the same file name before the
 * movie strategies get their turn, so movie layouts would otherwise pay the
 * regex twice per file.
 */
const extractCache = new MemoryCache<{ season?: number; episode?: number; episodeEnd?: number }>({
	ttlMs: -1,
	maxSize: extractSeasonEpisodeCacheMaxSize(systemResourcesService),
	name: "extract-episode",
});

export function extractSeasonEpisode(fileName: string): { season?: number; episode?: number; episodeEnd?: number } {
	const cached = extractCache.get(fileName);
	if (cached !== null) return { ...cached };

	const result = extractSeasonEpisodeUncached(fileName);
	extractCache.set(fileName, result);

	return { ...result };
}

function extractSeasonEpisodeUncached(fileName: string): { season?: number; episode?: number; episodeEnd?: number } {
	const match = fileName.match(EPISODE_FILE_PATTERN);
	if (!match?.groups) return {};

	const { season, season_alt, episode, episode_alt, episode_only, range_end, range_end_alt, range_end_only } = match.groups;
	const seasonStr = season ?? season_alt;
	const episodeStr = episode ?? episode_alt ?? episode_only;
	const endStr = range_end ?? range_end_alt ?? range_end_only;
	const episodeNumber = episodeStr ? Number.parseInt(episodeStr, 10) : undefined;
	const endNumber = endStr ? Number.parseInt(endStr, 10) : undefined;

	return {
		...(seasonStr ? { season: Number.parseInt(seasonStr, 10) } : {}),
		...(episodeNumber === undefined ? {} : { episode: episodeNumber }),
		...(episodeNumber !== undefined && endNumber !== undefined && endNumber > episodeNumber ? { episodeEnd: endNumber } : {}),
	};
}

/**
 * Resolves the season/episode numbers a series strategy should use for a file:
 * the parsed identity first, then the episode extractor as fallback, with the
 * enclosing season folder as the last season source.
 */
export function resolveEpisodeNumbers(
	fileName: string,
	fileIdentity: MediaIdentity | null,
	folderSeason?: number,
): { season?: number | undefined; episode?: number | undefined; episodeEnd?: number | undefined } {
	let season = fileIdentity?.season ?? folderSeason;
	let episode = fileIdentity?.episode;
	let episodeEnd = fileIdentity?.episodeEnd;

	if (episode === undefined) {
		const extracted = extractSeasonEpisode(fileName);
		season ??= extracted.season;
		episode = extracted.episode;
		episodeEnd = extracted.episodeEnd;
	}

	return { season, episode, episodeEnd };
}

/**
 * Drops a bare episode number from the fallback title: `Show - 05.mkv` parses as a movie titled
 * "Show - 05" and only the extractor knows 5 is the episode, so the title the strategies adopt as
 * the show title would otherwise put each episode in a show of its own. The text before the bare
 * number match, parsed on its own, is the show title; an empty or marker-only prefix (`05 - Pilot`,
 * `Episode 02`) leaves the identity untouched, as does any SxxExx/NxN identity, whose title never
 * carried the number.
 */
function identityWithoutBareEpisodeNumber(fileName: string, identity: MediaIdentity | null): MediaIdentity | null {
	if (!identity || identity.episode !== undefined) return identity;

	const match = fileName.match(EPISODE_FILE_PATTERN);
	if (!match?.groups?.episode_only) return identity;

	const prefixIdentity = parseFileName(fileName.slice(0, match.index));
	if (!prefixIdentity) return identity;

	const title = prefixIdentity.title
		.replace(TITLE_TAIL_PATTERN, "")
		.replace(EPISODE_MARKER_WORD_TAIL_PATTERN, "")
		.replace(TITLE_TAIL_PATTERN, "");
	if (!title || title.length >= identity.title.length) return identity;

	return { ...identity, title };
}

/**
 * The episode a series file names, with its parsed identity for the title step. `null` when the file names no
 * season and episode, so the strategy does not claim it.
 */
export function resolveFileEpisode(
	fileName: string,
	folderSeason?: number,
): { fileIdentity: MediaIdentity | null; season: number; episode: number; episodeEnd: number | undefined } | null {
	const fileIdentity = parseFileName(fileName);
	const { season, episode, episodeEnd } = resolveEpisodeNumbers(fileName, fileIdentity, folderSeason);
	if (season === undefined || episode === undefined) return null;

	return { fileIdentity: identityWithoutBareEpisodeNumber(fileName, fileIdentity), season, episode, episodeEnd };
}

/** Season number of a season folder name (`Season 3`, `Sezon 3`, `S3`); `Specials` is season 0. `undefined` for any other name. */
export function readSeasonFolderNumber(folderName: string): number | undefined {
	const match = SEASON_FOLDER_PATTERN.exec(folderName);
	if (!match) return undefined;

	return match[1] === undefined ? 0 : Number.parseInt(match[1], 10);
}

/** Upper bound on episodes a single file may claim — longer "ranges" are scene noise. */
export const MAX_EPISODE_RANGE_SPAN = 12;

/**
 * Episodes covered by the identity when it names a range (S01E03-E05 → 3).
 * `undefined` for movies, single episodes, descending and over-long ranges.
 */
export function episodeRangeSpan(identity: MediaIdentity | null | undefined): number | undefined {
	if (identity?.type !== "episode" || identity.episode === undefined) return undefined;

	const span = (identity.episodeEnd ?? identity.episode) - identity.episode + 1;
	if (span <= 1 || span > MAX_EPISODE_RANGE_SPAN) return undefined;

	return span;
}

/**
 * Episode numbers covered by the parsed identity: `[3]` for a plain SxxExx
 * file, `[3, 4, 5]` for S01E03-E05. `undefined` when the file is not a
 * multi-episode candidate (movies, single episodes, malformed ranges).
 */
export function episodeRangeTargets(identity: MediaIdentity | null | undefined): number[] | undefined {
	const span = episodeRangeSpan(identity);
	if (span === undefined || identity?.episode === undefined) return undefined;

	const start = identity.episode;

	return Array.from({ length: span }, (_, index) => start + index);
}

/**
 * The TMDB and IMDb ids a media manager named in the path (`[tmdbid-329]`, `{imdb-tt0107290}`). The parts are
 * checked nearest first, so a file's own name beats its folders; the first valid id of each provider wins.
 */
function acceptsProviderId(provider: string, id: string): boolean {
	if (provider === "imdb") return IMDB_ID_PATTERN.test(id);
	if (provider === "tmdb" || provider === "tvdb" || provider === "anidb") return TMDB_ID_PATTERN.test(id);

	return true;
}

export function extractPathProviderIds(
	parts: readonly string[],
	providerIds: readonly string[] = currentProviderIds(),
): Record<string, string> {
	const ids: Record<string, string> = {};
	let pattern: RegExp | undefined;
	// Nearest part first (reverse index order, no reversed copy). A part
	// without an opening bracket cannot match — the tag pattern requires one
	// of `[{(` — so it skips both the matchAll scan and the pattern build.
	for (let index = parts.length - 1; index >= 0; index--) {
		const part = parts[index];
		if (part === undefined || !PROVIDER_TAG_OPEN_PATTERN.test(part)) continue;

		pattern ??= providerIdTagPattern(providerIds);
		for (const match of part.matchAll(pattern)) {
			const provider = match.groups?.provider?.toLowerCase();
			const id = match.groups?.id ?? "";
			if (!(provider && id) || ids[provider] !== undefined || !acceptsProviderId(provider, id)) continue;
			ids[provider] = provider === "imdb" ? id.toLowerCase() : id;
		}
	}

	return ids;
}

/** Shared title-resolution logic used by both series-basic and series-categorized strategies. */
export function resolveShowTitle(
	showIdentity: MediaIdentity,
	fileIdentity: MediaIdentity | null,
): { title: string; year: number | undefined } {
	let title = showIdentity.title;
	const year = showIdentity.year ?? fileIdentity?.year;
	if (YEAR_FOLDER_PATTERN.test(title) && fileIdentity?.title && !YEAR_TITLE_PATTERN.test(fileIdentity.title)) {
		title = fileIdentity.title;
	} else if (
		fileIdentity?.title &&
		fileIdentity.title.length > title.length &&
		fileIdentity.title.toLowerCase().startsWith(title.toLowerCase())
	) {
		title = fileIdentity.title;
	}

	return { title, year };
}

/** Builds the tv_show result both series strategies return; the episode-range tail is
 * present only when the file actually spans more than one episode. */
export function createEpisodeResult({
	title,
	year,
	season,
	episode,
	episodeEnd,
}: {
	title: string;
	year: number | undefined;
	season: number | undefined;
	episode: number | undefined;
	episodeEnd: number | undefined;
}): RecognitionResult {
	return {
		type: "tv_show",
		identity: { title, year, type: "episode", season, episode, ...(episodeEnd === undefined ? {} : { episodeEnd }) },
	};
}
