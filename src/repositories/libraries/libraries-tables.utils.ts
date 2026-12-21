import { MINUTE } from "@/config/server/server.constants";
import { defineTableAccess } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import { MemoryCache } from "@/utils/cache/memory.cache";

import type { LibraryPathStats, LibraryStats, LibraryStatsCaches } from "./libraries.types";

export const libraries = defineTableAccess("libraries", {
	primaryKeyColumn: "id",
});
export const libraryPaths = defineTableAccess("libraryPaths", {
	primaryKeyColumn: "id",
});

export function createLibraryStatsCaches(): LibraryStatsCaches {
	return {
		libraryStatsCache: new MemoryCache<LibraryStats>({
			ttlMs: MINUTE,
			maxSize: 100,
			name: "library-stats",
		}),
		pathStatsCache: new MemoryCache<LibraryPathStats>({
			ttlMs: MINUTE,
			maxSize: 500,
			name: "library-path-stats",
		}),
	};
}

export function clearStatsCaches(caches: LibraryStatsCaches): void {
	caches.libraryStatsCache.clear();
	caches.pathStatsCache.clear();
}
