import type { schema } from "@/integrations/drizzle-orm/database.schema";
import type { MemoryCache } from "@/utils/cache/memory.cache";

export interface LibraryStats {
	totalMediaFiles: number;
	totalSize: number;
}

export interface LibraryPathStats {
	fileCount: number;
	totalSize: number;
}

export type EnrichedLibraryPath = typeof schema.libraryPaths.$inferSelect & LibraryPathStats & { size: number };

/** One stored library path row, as the detail read loads it. */
export type LibraryPathRow = typeof schema.libraryPaths.$inferSelect;

export interface LibraryRelations {
	paths: Map<string, EnrichedLibraryPath[]>;
	mediaFiles: Map<string, Array<typeof schema.mediaFiles.$inferSelect>>;
	stats: Map<string, LibraryStats>;
}

/**
 * Opt-in suppression of relation loads the caller will discard (the library
 * routes prune `paths` and the stats keys unless asked for them). Absent or
 * false keeps the fields-driven default every internal caller relies on.
 * `skipStats` suppresses the library aggregate and the per-path enrichment
 * too (loaded paths then carry zero counts), so it is only for callers that
 * discard every count — an internal read that needs the paths themselves.
 */
export interface LibraryRelationsLoadOptions {
	skipPaths?: boolean | undefined;
	skipStats?: boolean | undefined;
	/**
	 * Carry the administrator configuration columns on a projected list read.
	 * They are only consumed by the `configuration` include, so the default
	 * (false) keeps a narrow projection narrow instead of selecting 14 extra
	 * columns for every row.
	 */
	configuration?: boolean | undefined;
	/**
	 * Path rows the caller already read for the requested library (by-id reads
	 * only): the relation loader uses them instead of selecting the rows again.
	 * They must be the library's complete path list, or paths would be lost.
	 */
	paths?: LibraryPathRow[] | undefined;
}

/** Aggregates served from memory; every write to a library or its paths clears them. */
export interface LibraryStatsCaches {
	readonly libraryStatsCache: MemoryCache<LibraryStats>;
	readonly pathStatsCache: MemoryCache<LibraryPathStats>;
}
