import { type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { buildContentRatingPolicyFilter, type ContentRatingPolicyFilter } from "@/repositories/catalog/metadata-filters.utils";
import { throwIfAborted } from "@/utils/async/cancellation.utils";

import {
	buildDiscoverEpisodeBranch,
	buildDiscoverMovieBranch,
	type DiscoverCardRow,
	mediaFileExists,
	readCandidatePage,
	toDiscoverCard,
} from "./discover-card.reader";

export interface RandomPickQuery {
	type: "movie" | "episode" | "any";
	libraryId?: string | undefined;
	genreId?: string | undefined;
	unwatched: boolean;
	profileId: string;
	/** Server-derived ceiling applied in SQL so a random pick can never be an excluded title. */
	rating?: ContentRatingPolicyFilter | undefined;
}

/**
 * Rejection-probe budget before the full candidate scan.
 *
 * Basis: one probe is a rowid seek plus its filter checks (~0.03 ms warm on a
 * temp 4k-row DB), while the `ORDER BY random()` fallback scans the filtered
 * set (9.14 ms at 4k rows on the real catalog, audit round 15). 256 probes
 * therefore cost roughly one fallback (256 × 0.03 ms ≈ 7.7 ms), and at 1%
 * candidate density the fallback rate drops from 0.99^24 ≈ 79% to
 * 0.99^256 ≈ 8%. An empty filtered set pays the probe budget plus one
 * fallback, so the worst case stays within about two fallbacks.
 *
 * Uniformity: a probe picks a uniform rowid from a source chosen in
 * proportion to its rowid span, so every filtered row is equally likely per
 * probe and a hit is uniform over the filtered set. Both paths run the same
 * branch filters (the probe only adds the rowid anchor), and the fallback is
 * uniform over the same set, so any mixture of probe hits and fallbacks is
 * uniform over the filtered set.
 */
const MAX_RANDOM_PROBES = 256;

interface RowidRange {
	min: number;
	max: number;
	span: number;
}

interface RandomSource {
	range: RowidRange;
	branch: (rowid?: number) => SQL;
}

function ratingFilter(policy: ContentRatingPolicyFilter | undefined): SQL {
	if (!policy) return sql``;

	return sql`and ${buildContentRatingPolicyFilter(policy)}`;
}

function genreFilter(metadataId: SQLiteColumn, genreId: string | undefined): SQL {
	if (genreId === undefined) return sql``;

	return sql`and exists (
		select 1 from ${schema.metadataGenres}
		where ${schema.metadataGenres.metadataId} = ${metadataId} and ${schema.metadataGenres.genreId} = ${genreId}
	)`;
}

/** Both history and any saved progress count as watched for the active profile. */
function unwatchedFilter(profileId: string, watchedFile: SQL): SQL {
	return sql`
		and not exists (
			select 1 from ${schema.watchedHistory}
			inner join ${schema.mediaFiles} on ${schema.mediaFiles.id} = ${schema.watchedHistory.mediaFileId}
			where ${schema.watchedHistory.profileId} = ${profileId} and ${watchedFile}
		)
		and not exists (
			select 1 from ${schema.playbackProgress}
			inner join ${schema.mediaFiles} on ${schema.mediaFiles.id} = ${schema.playbackProgress.mediaFileId}
			where ${schema.playbackProgress.profileId} = ${profileId} and ${watchedFile}
		)
	`;
}

function movieBranch(query: RandomPickQuery, rowid?: number): SQL {
	const playable = mediaFileExists(sql`${schema.mediaFiles.movieId} = ${schema.movies.id}`, query.libraryId);
	const genre = genreFilter(schema.metadata.id, query.genreId);
	let watched = sql``;
	if (query.unwatched) {
		watched = unwatchedFilter(query.profileId, sql`${schema.mediaFiles.metadataId} = ${schema.metadata.id}`);
	}
	const anchor = rowid === undefined ? sql`` : sql`and ${schema.metadata}.rowid = ${rowid}`;

	return buildDiscoverMovieBranch({
		where: sql`and ${playable} ${genre} ${watched} ${ratingFilter(query.rating)} ${anchor}`,
		available: sql`1`,
		airDate: sql`${schema.metadata.releaseDate}`,
	});
}

function episodeBranch(query: RandomPickQuery, rowid?: number): SQL {
	// A series is reachable only through a library file, and the pick itself needs a file to play.
	const seriesInLibrary = mediaFileExists(sql`${schema.mediaFiles.metadataId} = ${schema.metadata.id}`, query.libraryId);
	const playable = mediaFileExists(sql`${schema.mediaFiles.episodeId} = ${schema.episodes.id}`, query.libraryId);
	const genre = genreFilter(schema.metadata.id, query.genreId);
	let watched = sql``;
	if (query.unwatched) {
		watched = unwatchedFilter(query.profileId, sql`${schema.mediaFiles.episodeId} = ${schema.episodes.id}`);
	}
	const anchor = rowid === undefined ? sql`` : sql`and ${schema.episodes}.rowid = ${rowid}`;

	return buildDiscoverEpisodeBranch({
		where: sql`and ${seriesInLibrary} and ${playable} ${genre} ${watched} ${ratingFilter(query.rating)} ${anchor}`,
		available: sql`1`,
		airDate: sql`${schema.episodes.airDate}`,
	});
}

/** min/max on a rowid b-tree are index seeks, not a scan of the catalog. */
function readRowidRanges(): { movie: RowidRange | null; episode: RowidRange | null } {
	const row = databaseFactory.getClient().get<{
		movie_min: number | null;
		movie_max: number | null;
		episode_min: number | null;
		episode_max: number | null;
	}>(sql`
		select
			(select min(rowid) from ${schema.metadata}) as movie_min,
			(select max(rowid) from ${schema.metadata}) as movie_max,
			(select min(rowid) from ${schema.episodes}) as episode_min,
			(select max(rowid) from ${schema.episodes}) as episode_max
	`);

	return {
		movie: toRowidRange(row?.movie_min, row?.movie_max),
		episode: toRowidRange(row?.episode_min, row?.episode_max),
	};
}

function toRowidRange(min: number | null | undefined, max: number | null | undefined): RowidRange | null {
	if (min === null || min === undefined || max === null || max === undefined) return null;

	return { min, max, span: max - min + 1 };
}

interface RandomSources {
	movie: RandomSource | null;
	episode: RandomSource | null;
}

function randomSources(query: RandomPickQuery): RandomSources {
	const ranges = readRowidRanges();
	return {
		movie:
			(query.type === "movie" || query.type === "any") && ranges.movie !== null
				? { range: ranges.movie, branch: (rowid) => movieBranch(query, rowid) }
				: null,
		episode:
			(query.type === "episode" || query.type === "any") && ranges.episode !== null
				? { range: ranges.episode, branch: (rowid) => episodeBranch(query, rowid) }
				: null,
	};
}

/** Choose between movies and episodes in proportion to their rowid spans. */
function chooseSource(sources: RandomSources): RandomSource | null {
	if (sources.movie === null) return sources.episode;
	if (sources.episode === null) return sources.movie;

	const total = sources.movie.range.span + sources.episode.range.span;

	return Math.random() * total < sources.movie.range.span ? sources.movie : sources.episode;
}

function probe(source: RandomSource): DiscoverCardRow | null {
	const rowid = source.range.min + Math.floor(Math.random() * source.range.span);
	const { rows } = readCandidatePage({ branches: [source.branch(rowid)], order: sql`c.id`, limit: 1 });
	const row = rows[0];

	return row === undefined ? null : toDiscoverCard(row);
}

/**
 * One card is picked by seeking a random rowid and checking the full filter on
 * that row. Bounded misses fall back to the original union scan so a sparse
 * candidate set still returns the same card set.
 */
export function findRandomPick(query: RandomPickQuery, signal?: AbortSignal): DiscoverCardRow | null {
	throwIfAborted(signal);

	const sources = randomSources(query);
	if (sources.movie === null && sources.episode === null) return null;

	for (let attempt = 0; attempt < MAX_RANDOM_PROBES; attempt++) {
		throwIfAborted(signal);

		const source = chooseSource(sources);
		const card = source === null ? null : probe(source);
		if (card !== null) {
			throwIfAborted(signal);

			return card;
		}
	}

	const branches: SQL[] = [];
	if (sources.movie !== null) branches.push(sources.movie.branch());
	if (sources.episode !== null) branches.push(sources.episode.branch());
	const { rows } = readCandidatePage({ branches, order: sql`random()`, limit: 1 });
	const row = rows[0];

	throwIfAborted(signal);

	return row === undefined ? null : toDiscoverCard(row);
}
