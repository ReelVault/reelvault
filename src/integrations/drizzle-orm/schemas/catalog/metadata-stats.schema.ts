import { integer, sqliteTable } from "drizzle-orm/sqlite-core";

/**
 * One row (`id = 1`) with the global metadata counters used by the admin
 * dashboard. Written in the same transaction as every metadata change;
 * `rebuildMetadataStats()` seeds and can repair it. Reads fall back to the live
 * aggregate until the boot backfill creates the row.
 */
export const catalogMetadataStats = sqliteTable("catalog_metadata_stats", {
	id: integer("id").primaryKey(),
	totalCount: integer("total_count").notNull().default(0),
	moviesCount: integer("movies_count").notNull().default(0),
	tvShowsCount: integer("tv_shows_count").notNull().default(0),
	lowConfidenceCount: integer("low_confidence_count").notNull().default(0),
	missingTranslationCount: integer("missing_translation_count").notNull().default(0),
});
