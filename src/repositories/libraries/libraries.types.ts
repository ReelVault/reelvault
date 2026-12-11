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

export interface LibraryRelations {
	paths: Map<string, EnrichedLibraryPath[]>;
	mediaFiles: Map<string, Array<typeof schema.mediaFiles.$inferSelect>>;
	stats: Map<string, LibraryStats>;
}

/** Aggregates served from memory; every write to a library or its paths clears them. */
export interface LibraryStatsCaches {
	readonly libraryStatsCache: MemoryCache<LibraryStats>;
	readonly pathStatsCache: MemoryCache<LibraryPathStats>;
}
