import type { schema } from "@/integrations/drizzle-orm/database.schema";

export type EpisodeRow = typeof schema.episodes.$inferSelect;

/** The ordering facts a series-scoped read carries beside each episode, which hydration must not see. */
interface EpisodeOrderingFacts {
	seasonNumber: number;
	metadataId: string;
	numberingMode: string | null;
}

/**
 * The episode row alone: an explicit pick, not a rest-spread, so a column
 * added to the table is a missing-property type error here instead of a
 * silently dropped field.
 */
export function toEpisodeRow(row: EpisodeRow & EpisodeOrderingFacts): EpisodeRow {
	return {
		id: row.id,
		stableKey: row.stableKey,
		seasonId: row.seasonId,
		imageId: row.imageId,
		episodeType: row.episodeType,
		episodeNumber: row.episodeNumber,
		absoluteNumber: row.absoluteNumber,
		title: row.title,
		overview: row.overview,
		airDate: row.airDate,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}
