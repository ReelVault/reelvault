import { type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { throwIfAborted } from "@/utils/cancellation.utils";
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

function movieBranch(query: RandomPickQuery): SQL {
	const playable = mediaFileExists(sql`${schema.mediaFiles.movieId} = ${schema.movies.id}`, query.libraryId);
	const genre = genreFilter(schema.metadata.id, query.genreId);
	let watched = sql``;
	if (query.unwatched) {
		watched = unwatchedFilter(query.profileId, sql`${schema.mediaFiles.metadataId} = ${schema.metadata.id}`);
	}

	return buildDiscoverMovieBranch({
		where: sql`and ${playable} ${genre} ${watched}`,
		available: sql`1`,
		airDate: sql`${schema.metadata.releaseDate}`,
	});
}

function episodeBranch(query: RandomPickQuery): SQL {
	// A series is reachable only through a library file, and the pick itself needs a file to play.
	const seriesInLibrary = mediaFileExists(sql`${schema.mediaFiles.metadataId} = ${schema.metadata.id}`, query.libraryId);
	const playable = mediaFileExists(sql`${schema.mediaFiles.episodeId} = ${schema.episodes.id}`, query.libraryId);
	const genre = genreFilter(schema.metadata.id, query.genreId);
	let watched = sql``;
	if (query.unwatched) {
		watched = unwatchedFilter(query.profileId, sql`${schema.mediaFiles.episodeId} = ${schema.episodes.id}`);
	}

	return buildDiscoverEpisodeBranch({
		where: sql`and ${seriesInLibrary} and ${playable} ${genre} ${watched}`,
		available: sql`1`,
		airDate: sql`${schema.episodes.airDate}`,
	});
}

/** Random picks are single rows, so the two branches are unioned and ordered in SQL. */
export function findRandomPick(query: RandomPickQuery, signal?: AbortSignal): DiscoverCardRow | null {
	throwIfAborted(signal);

	const branches: SQL[] = [];
	if (query.type === "movie" || query.type === "any") branches.push(movieBranch(query));
	if (query.type === "episode" || query.type === "any") branches.push(episodeBranch(query));
	if (branches.length === 0) return null;

	const { rows } = readCandidatePage({ branches, order: sql`random()`, limit: 1 });
	const row = rows[0];

	throwIfAborted(signal);

	return row === undefined ? null : toDiscoverCard(row);
}
