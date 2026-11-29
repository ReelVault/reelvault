import { type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { throwIfAborted } from "@/utils/cancellation.utils";

const IMAGE_PATH_PREFIX = "/v1/images/";

export interface UpcomingQuery {
	/** Inclusive UTC day, `YYYY-MM-DD`. */
	from: string;
	/** Inclusive UTC day, `YYYY-MM-DD`. */
	to: string;
	libraryId?: string | undefined;
	type?: "movie" | "episode" | "any" | undefined;
	page: number;
	limit: number;
}

export interface UpcomingItem {
	id: string;
	type: "movie" | "episode";
	title: string;
	subtitle: string | null;
	imagePath: string | null;
	year: number | null;
	airDate: string | null;
	seasonNumber: number | null;
	episodeNumber: number | null;
	absoluteNumber: number | null;
	available: boolean;
}

interface RawUpcomingRow {
	id: string;
	type: "movie" | "episode";
	title: string;
	subtitle: string | null;
	imagePath: string | null;
	year: number | null;
	airDate: string | null;
	seasonNumber: number | null;
	episodeNumber: number | null;
	absoluteNumber: number | null;
	available: number;
	total: number;
}

function imagePath(imageId: SQL): SQL {
	return sql`case when ${imageId} is null then null else ${IMAGE_PATH_PREFIX} || ${imageId} end`;
}

function metadataPoster(metadataId: SQLiteColumn): SQL {
	return imagePath(
		sql`(select mi.image_id from ${schema.metadataImages} mi
			where mi.metadata_id = ${metadataId} and mi.image_type = 'poster' limit 1)`,
	);
}

/** A title is in scope only when a file in an accessible library carries it. */
function mediaFileExists(target: SQL, libraryId: string | undefined): SQL {
	const library = libraryId === undefined ? sql`` : sql`and ${schema.mediaFiles.libraryId} = ${libraryId}`;

	return sql`exists (
		select 1 from ${schema.mediaFiles}
		where ${target} and ${schema.mediaFiles.isEnabled} = 1 ${library}
	)`;
}

function dateInRange(date: SQLiteColumn, query: UpcomingQuery): SQL {
	const day = sql`substr(${date}, 1, 10)`;

	return sql`${day} >= ${query.from} and ${day} <= ${query.to}`;
}

function movieBranch(query: UpcomingQuery): SQL {
	const inLibrary = mediaFileExists(sql`${schema.mediaFiles.metadataId} = ${schema.metadata.id}`, query.libraryId);
	const available = mediaFileExists(sql`${schema.mediaFiles.movieId} = ${schema.movies.id}`, query.libraryId);

	return sql`
		select ${schema.metadata.id} as id,
			'movie' as type,
			${schema.metadata.title} as title,
			null as subtitle,
			${metadataPoster(schema.metadata.id)} as imagePath,
			cast(substr(${schema.metadata.releaseDate}, 1, 4) as integer) as year,
			substr(${schema.metadata.releaseDate}, 1, 10) as airDate,
			null as seasonNumber,
			null as episodeNumber,
			null as absoluteNumber,
			case when ${available} then 1 else 0 end as available
		from ${schema.metadata}
		inner join ${schema.movies} on ${schema.movies.metadataId} = ${schema.metadata.id}
		where ${schema.metadata.type} = 'movie'
			and ${dateInRange(schema.metadata.releaseDate, query)}
			and ${inLibrary}
	`;
}

function episodeBranch(query: UpcomingQuery): SQL {
	// The series must be in a library even when this particular episode has no file yet.
	const seriesInLibrary = mediaFileExists(sql`${schema.mediaFiles.metadataId} = ${schema.metadata.id}`, query.libraryId);
	const available = mediaFileExists(sql`${schema.mediaFiles.episodeId} = ${schema.episodes.id}`, query.libraryId);
	const poster = imagePath(
		sql`coalesce(${schema.episodes.imageId}, (select mi.image_id from ${schema.metadataImages} mi
			where mi.metadata_id = ${schema.metadata.id} and mi.image_type = 'poster' limit 1))`,
	);

	return sql`
		select ${schema.episodes.id} as id,
			'episode' as type,
			coalesce(${schema.episodes.title}, 'Episode ' || ${schema.episodes.episodeNumber}) as title,
			${schema.metadata.title} as subtitle,
			${poster} as imagePath,
			cast(substr(${schema.metadata.releaseDate}, 1, 4) as integer) as year,
			substr(${schema.episodes.airDate}, 1, 10) as airDate,
			${schema.seasons.seasonNumber} as seasonNumber,
			${schema.episodes.episodeNumber} as episodeNumber,
			${schema.episodes.absoluteNumber} as absoluteNumber,
			case when ${available} then 1 else 0 end as available
		from ${schema.episodes}
		inner join ${schema.seasons} on ${schema.seasons.id} = ${schema.episodes.seasonId}
		inner join ${schema.metadata} on ${schema.metadata.id} = ${schema.seasons.metadataId}
		where ${schema.metadata.type} = 'tv_show'
			and ${schema.episodes.airDate} is not null
			and ${dateInRange(schema.episodes.airDate, query)}
			and ${seriesInLibrary}
	`;
}

function toItem(row: RawUpcomingRow): UpcomingItem {
	return {
		id: row.id,
		type: row.type,
		title: row.title,
		subtitle: row.subtitle,
		imagePath: row.imagePath,
		year: row.year,
		airDate: row.airDate,
		seasonNumber: row.seasonNumber,
		episodeNumber: row.episodeNumber,
		absoluteNumber: row.absoluteNumber,
		available: row.available === 1,
	};
}

/**
 * The calendar unions two differently keyed sources (movie metadata and episode
 * rows) and needs one SQL-side sort and LIMIT across both, so the branches are
 * assembled with Drizzle's `sql` template rather than two separate queries.
 */
export function findUpcoming(query: UpcomingQuery, signal?: AbortSignal): { items: UpcomingItem[]; total: number } {
	throwIfAborted(signal);

	const branches: SQL[] = [];
	if (query.type === undefined || query.type === "any" || query.type === "movie") branches.push(movieBranch(query));
	if (query.type === undefined || query.type === "any" || query.type === "episode") branches.push(episodeBranch(query));
	if (branches.length === 0) return { items: [], total: 0 };

	const candidates = sql`with candidates as (${sql.join(branches, sql` union all `)})`;
	const rows = databaseFactory.getClient().all<RawUpcomingRow>(sql`
		${candidates}
		select c.id as id,
			c.type as type,
			c.title as title,
			c.subtitle as subtitle,
			c.imagePath as imagePath,
			c.year as year,
			c.airDate as airDate,
			c.seasonNumber as seasonNumber,
			c.episodeNumber as episodeNumber,
			c.absoluteNumber as absoluteNumber,
			c.available as available,
			count(*) over () as total
		from candidates c
		order by c.airDate asc, c.id asc
		limit ${query.limit} offset ${(query.page - 1) * query.limit}
	`);

	throwIfAborted(signal);

	const first = rows[0];

	return { items: rows.map((row) => toItem(row)), total: first?.total ?? 0 };
}
