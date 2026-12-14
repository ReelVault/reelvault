/** Point-in-time view of one named cache, as the admin cache-stats page shows it. */
export interface MemoryCacheStats {
	name: string;
	entries: number;
	maxSize: number | null; // null = no limit
	hits: number;
	misses: number;
	hitRate: number | null; // null until first miss/hit is recorded
	evictions: number; // LRU + TTL only — explicit delete()/clear() don't count
	pendingLoads: number; // in-flight getOrSet() computations, deduped
}

type StatsSnapshot = () => Omit<MemoryCacheStats, "name">;

interface NamedCacheEntry {
	snapshot: StatsSnapshot;
	clear: () => void;
}

// Instances are module singletons, so holding these closures does not extend their lifetime.
const namedCaches = new Map<string, NamedCacheEntry>();

/** Registers a named cache's stats and clear under its name, replacing any earlier registration. */
export function registerNamedCache(name: string, snapshot: StatsSnapshot, clear: () => void): void {
	namedCaches.set(name, { snapshot, clear });
}

/** Drops a registration, but only when it is still the one this snapshot made. */
export function unregisterNamedCache(name: string, snapshot: StatsSnapshot | undefined): void {
	if (namedCaches.get(name)?.snapshot === snapshot) namedCaches.delete(name);
}

/**
 * Clears every named cache without dropping its registration, so a following
 * read recomputes from current data. Test isolation uses this instead of
 * listing each process-wide cache by hand.
 */
export function clearNamedCaches(): void {
	for (const entry of namedCaches.values()) entry.clear();
}

export function cacheRegistrySnapshot(): MemoryCacheStats[] {
	return [...namedCaches.entries()]
		.map(([name, entry]) => ({ ...entry.snapshot(), name }))
		.toSorted((a, b) => a.name.localeCompare(b.name));
}
