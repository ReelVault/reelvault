import { type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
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
