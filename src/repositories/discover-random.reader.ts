import { type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { throwIfAborted } from "@/utils/cancellation.utils";
import {
	type DiscoverCardRow,
	imagePath,
	mediaFileExists,
	metadataPoster,
	type RawDiscoverCardRow,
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

	return sql`
		select ${schema.metadata.id} as id,
			'movie' as type,
			${schema.metadata.title} as title,
			null as subtitle,
			${metadataPoster(schema.metadata.id)} as imagePath,
			cast(substr(${schema.metadata.releaseDate}, 1, 4) as integer) as year,
			${schema.metadata.releaseDate} as airDate,
			null as seasonNumber,
			null as episodeNumber,
			null as absoluteNumber,
			1 as available
		from ${schema.metadata}
		inner join ${schema.movies} on ${schema.movies.metadataId} = ${schema.metadata.id}
		where ${schema.metadata.type} = 'movie'
			and ${playable}
			${genre}
			${watched}
	`;
}

function episodeBranch(query: RandomPickQuery): SQL {
	// A series is reachable only through a library file, and the pick itself needs a file to play.
	const seriesInLibrary = mediaFileExists(sql`${schema.mediaFiles.metadataId} = ${schema.metadata.id}`, query.libraryId);
	const playable = mediaFileExists(sql`${schema.mediaFiles.episodeId} = ${schema.episodes.id}`, query.libraryId);
	const poster = imagePath(
		sql`coalesce(${schema.episodes.imageId}, (select mi.image_id from ${schema.metadataImages} mi
			where mi.metadata_id = ${schema.metadata.id} and mi.image_type = 'poster' limit 1))`,
	);
	const genre = genreFilter(schema.metadata.id, query.genreId);
	let watched = sql``;
	if (query.unwatched) {
		watched = unwatchedFilter(query.profileId, sql`${schema.mediaFiles.episodeId} = ${schema.episodes.id}`);
	}

	return sql`
		select ${schema.episodes.id} as id,
			'episode' as type,
			coalesce(${schema.episodes.title}, 'Episode ' || ${schema.episodes.episodeNumber}) as title,
			${schema.metadata.title} as subtitle,
			${poster} as imagePath,
			cast(substr(${schema.metadata.releaseDate}, 1, 4) as integer) as year,
			${schema.episodes.airDate} as airDate,
			${schema.seasons.seasonNumber} as seasonNumber,
			${schema.episodes.episodeNumber} as episodeNumber,
			${schema.episodes.absoluteNumber} as absoluteNumber,
			1 as available
		from ${schema.episodes}
		inner join ${schema.seasons} on ${schema.seasons.id} = ${schema.episodes.seasonId}
		inner join ${schema.metadata} on ${schema.metadata.id} = ${schema.seasons.metadataId}
		where ${schema.metadata.type} = 'tv_show'
			and ${seriesInLibrary}
			and ${playable}
			${genre}
			${watched}
	`;
}

/**
 * Both candidate kinds are keyed differently (movie metadata vs episode row), so
 * one SQL union is used to let SQLite choose the single random pick directly.
 */
export function findRandomPick(query: RandomPickQuery, signal?: AbortSignal): DiscoverCardRow | null {
	throwIfAborted(signal);

	const branches: SQL[] = [];
	if (query.type === "movie" || query.type === "any") branches.push(movieBranch(query));
	if (query.type === "episode" || query.type === "any") branches.push(episodeBranch(query));
	if (branches.length === 0) return null;

	const candidates = sql`with candidates as (${sql.join(branches, sql` union all `)})`;
	const row = databaseFactory.getClient().get<RawDiscoverCardRow | undefined>(sql`
		${candidates}
		select * from candidates order by random() limit 1
	`);

	throwIfAborted(signal);

	return row === undefined ? null : toDiscoverCard(row);
}
