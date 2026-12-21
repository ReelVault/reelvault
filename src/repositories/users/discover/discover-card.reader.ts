import { type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";

const IMAGE_PATH_PREFIX = "/v1/images/";

/** The card both discovery picks return, without the random pick's reason. */
export interface DiscoverCardRow {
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

export interface RawDiscoverCardRow {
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
}

export function imagePath(imageId: SQL): SQL {
	return sql`case when ${imageId} is null then null else ${IMAGE_PATH_PREFIX} || ${imageId} end`;
}

export function metadataPoster(metadataId: SQLiteColumn): SQL {
	return imagePath(
		sql`(select mi.image_id from ${schema.metadataImages} mi
			where mi.metadata_id = ${metadataId} and mi.image_type = 'poster' limit 1)`,
	);
}

/** A title is in scope only when an enabled file in an accessible library carries it. */
export function mediaFileExists(target: SQL, libraryId: string | undefined): SQL {
	const library = libraryId === undefined ? sql`` : sql`and ${schema.mediaFiles.libraryId} = ${libraryId}`;

	return sql`exists (
		select 1 from ${schema.mediaFiles}
		where ${target} and ${schema.mediaFiles.isEnabled} = 1 ${library}
	)`;
}

export function toDiscoverCard(row: RawDiscoverCardRow): DiscoverCardRow {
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

/** The expressions a discovery mode supplies to the shared card branches. */
export interface DiscoverBranchOptions {
	/** Extra WHERE terms, each starting with `and`. */
	where: SQL;
	/** Expression producing 1 when the pick has a playable file. */
	available: SQL;
	/** Expression for the day shown on the card. */
	airDate: SQL;
}

/** Movie source shared by the random pick and the upcoming calendar. */
export function buildDiscoverMovieBranch({ where, available, airDate }: DiscoverBranchOptions): SQL {
	return sql`
		select ${schema.metadata.id} as id,
			'movie' as type,
			${schema.metadata.title} as title,
			null as subtitle,
			${metadataPoster(schema.metadata.id)} as imagePath,
			cast(substr(${schema.metadata.releaseDate}, 1, 4) as integer) as year,
			${airDate} as airDate,
			null as seasonNumber,
			null as episodeNumber,
			null as absoluteNumber,
			${available} as available
		from ${schema.metadata}
		inner join ${schema.movies} on ${schema.movies.metadataId} = ${schema.metadata.id}
		where ${schema.metadata.type} = 'movie'
			${where}
	`;
}

/** Episode source shared by the random pick and the upcoming calendar. */
export function buildDiscoverEpisodeBranch({ where, available, airDate }: DiscoverBranchOptions): SQL {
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
			${airDate} as airDate,
			${schema.seasons.seasonNumber} as seasonNumber,
			${schema.episodes.episodeNumber} as episodeNumber,
			${schema.episodes.absoluteNumber} as absoluteNumber,
			${available} as available
		from ${schema.episodes}
		inner join ${schema.seasons} on ${schema.seasons.id} = ${schema.episodes.seasonId}
		inner join ${schema.metadata} on ${schema.metadata.id} = ${schema.seasons.metadataId}
		where ${schema.metadata.type} = 'tv_show'
			${where}
	`;
}

/**
 * Both discovery modes union two differently keyed sources (movie metadata and
 * episode rows), then sort and paginate the union in SQL. One CTE assembly keeps
 * the card projection and the window total in a single place.
 */
export function readCandidatePage({
	branches,
	order,
	limit,
	offset,
	withTotal = false,
}: {
	branches: SQL[];
	order: SQL;
	limit: number;
	offset?: number | undefined;
	withTotal?: boolean | undefined;
}): { rows: Array<RawDiscoverCardRow & { total?: number | undefined }>; total: number } {
	const candidates = sql`with candidates as (${sql.join(branches, sql` union all `)})`;
	const columns = withTotal ? sql`c.*, count(*) over () as total` : sql`c.*`;
	const paging = offset === undefined ? sql`` : sql`offset ${offset}`;
	const rows = databaseFactory.getClient().all<RawDiscoverCardRow & { total?: number | undefined }>(sql`
		${candidates}
		select ${columns}
		from candidates c
		order by ${order}
		limit ${limit}
		${paging}
	`);

	return { rows, total: rows[0]?.total ?? 0 };
}
