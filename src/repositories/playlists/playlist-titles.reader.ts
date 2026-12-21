import { and, eq, inArray } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { episodes } from "@/integrations/drizzle-orm/schemas/catalog/episodes.schema";
import { metadata } from "@/integrations/drizzle-orm/schemas/catalog/metadata.schema";
import { movies } from "@/integrations/drizzle-orm/schemas/catalog/movies.schema";
import { seasons } from "@/integrations/drizzle-orm/schemas/catalog/seasons.schema";
import { mediaFiles } from "@/integrations/drizzle-orm/schemas/media/media-files.schema";

/** A title a playlist item can refer to, with what the visibility rules need to judge it. */
export interface PlaylistTitle {
	id: string;
	/** The stored rating. An episode carries its show's rating. `isRatingAllowed` trims it before comparing. */
	contentRating: string | null;
	/** True when an enabled media file plays the title. */
	playable: boolean;
}

/**
 * Resolves playlist item ids in a fixed number of queries per chunk, never one query per item. An id names a movie
 * (a metadata row of type movie) or an episode (an episode row). Ids matching neither, such as a series, are absent.
 */
export const playlistTitlesReader = {
	async findByIds(ids: readonly string[], tx?: DatabaseTransaction): Promise<Map<string, PlaylistTitle>> {
		const uniqueIds = [...new Set(ids)];
		const client = databaseFactory.getClient({ tx });

		const movieRows = await mapChunked(uniqueIds, async (chunk) => {
			return await client
				.select({ id: metadata.id, contentRating: metadata.contentRating })
				.from(metadata)
				.where(and(eq(metadata.type, "movie"), inArray(metadata.id, chunk)));
		});
		const episodeRows = await mapChunked(uniqueIds, async (chunk) => {
			return await client
				.select({ id: episodes.id, contentRating: metadata.contentRating })
				.from(episodes)
				.innerJoin(seasons, eq(seasons.id, episodes.seasonId))
				.innerJoin(metadata, eq(metadata.id, seasons.metadataId))
				.where(inArray(episodes.id, chunk));
		});

		const playableMovieRows = await mapChunked(
			movieRows.map((row) => row.id),
			async (chunk) => {
				return await client
					.select({ metadataId: movies.metadataId })
					.from(mediaFiles)
					.innerJoin(movies, eq(movies.id, mediaFiles.movieId))
					.where(and(eq(mediaFiles.isEnabled, true), inArray(movies.metadataId, chunk)));
			},
		);
		const playableEpisodeRows = await mapChunked(
			episodeRows.map((row) => row.id),
			async (chunk) => {
				return await client
					.select({ episodeId: mediaFiles.episodeId })
					.from(mediaFiles)
					.where(and(eq(mediaFiles.isEnabled, true), inArray(mediaFiles.episodeId, chunk)));
			},
		);

		const playable = new Set<string>([
			...playableMovieRows.map((row) => row.metadataId),
			...playableEpisodeRows.flatMap((row) => (row.episodeId ? [row.episodeId] : [])),
		]);

		const titles = new Map<string, PlaylistTitle>();
		// Two row groups, one pass each: merging them into a third array only to iterate it copies every row.
		for (const rows of [movieRows, episodeRows]) {
			for (const row of rows) {
				titles.set(row.id, { id: row.id, contentRating: row.contentRating, playable: playable.has(row.id) });
			}
		}

		return titles;
	},
};
