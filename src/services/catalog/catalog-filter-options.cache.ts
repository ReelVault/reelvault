import type { CatalogFilterOptions } from "@reelvault/sdk/common";

import { env } from "@/config/env.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { detach } from "@/utils/async/promise.utils";
import { errorMessage } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

export const CATALOG_FILTER_OPTIONS_TTL_MS = 5 * 60_000;
export const CATALOG_FILTER_OPTIONS_MAX_STALE_MS = 15 * 60_000;

export type CatalogFilterValues = Omit<CatalogFilterOptions, "updatedAt">;

interface CatalogFilterOptionsCacheEntry {
	values: CatalogFilterValues;
	computedAt: number;
	forcedStale: boolean;
	/** Settings-store revision the values were computed under; a write moves it and stales the entry. */
	settingsRevision: number;
}

export interface CatalogFilterOptionsCacheOptions {
	ttlMs?: number | undefined;
	maxStaleMs?: number | undefined;
	enabled?: boolean | undefined;
	now?: (() => number) | undefined;
	/** Current settings revision; defaults to the system-settings store's counter. */
	settingsRevision?: (() => number) | undefined;
	onRefreshError?: ((error: unknown) => void) | undefined;
}

export interface CatalogFilterOptionsCache {
	getCatalogFilterOptions(loader: () => Promise<CatalogFilterValues>): Promise<CatalogFilterOptions>;
	markStale(): void;
	clear(): void;
}

const logger = createLogger("CatalogFilterOptionsCache");

function toOptions(entry: CatalogFilterOptionsCacheEntry): CatalogFilterOptions {
	return { ...entry.values, updatedAt: new Date(entry.computedAt).toISOString() };
}

/**
 * One global entry: the filter values depend only on catalog content, never on the viewer.
 * Fresh for `ttlMs`; between the TTL and `maxStaleMs` a read serves the stale values and
 * coalesces one background refresh; beyond `maxStaleMs` a read blocks on a fresh computation.
 * No timers: staleness is decided on read, and a background refresh is detached work.
 */
export function createCatalogFilterOptionsCache(options: CatalogFilterOptionsCacheOptions = {}): CatalogFilterOptionsCache {
	const ttlMs = options.ttlMs ?? CATALOG_FILTER_OPTIONS_TTL_MS;
	const maxStaleMs = options.maxStaleMs ?? CATALOG_FILTER_OPTIONS_MAX_STALE_MS;
	const enabled = options.enabled ?? true;
	const now = options.now ?? (() => Date.now());
	const settingsRevision = options.settingsRevision ?? (() => systemSettingsStore.revision);
	const onRefreshError =
		options.onRefreshError ??
		((error: unknown) => {
			logger.warn("Catalog filter options background refresh failed — serving the stale values", {
				error: errorMessage(error),
			});
		});

	let entry: CatalogFilterOptionsCacheEntry | undefined;
	let inFlight: Promise<CatalogFilterOptionsCacheEntry> | undefined;
	// Bumped by markStale/clear so a load started before the invalidation cannot store its
	// pre-write values over the entry the invalidation just marked stale.
	let generation = 0;

	async function loadAndStore(loader: () => Promise<CatalogFilterValues>): Promise<CatalogFilterOptionsCacheEntry> {
		let loadGeneration = generation;
		let values = await loader();
		// A write landed while this load was in flight (the generation moved): the values just
		// computed may predate it, so a blocking reader must not be handed them. Load once more —
		// the retry reads the database after the invalidation it raced, and its result is returned
		// even if writes keep racing it, rather than chasing them without bound.
		if (loadGeneration !== generation) {
			loadGeneration = generation;
			values = await loader();
		}
		const freshEntry: CatalogFilterOptionsCacheEntry = {
			values,
			computedAt: now(),
			forcedStale: false,
			settingsRevision: settingsRevision(),
		};
		if (enabled && loadGeneration === generation) entry = freshEntry;

		return freshEntry;
	}

	function loadCoalesced(loader: () => Promise<CatalogFilterValues>): Promise<CatalogFilterOptionsCacheEntry> {
		if (inFlight) return inFlight;

		const slot: { promise?: Promise<CatalogFilterOptionsCacheEntry> | undefined } = {};
		const promise = (async () => {
			try {
				return await loadAndStore(loader);
			} finally {
				if (inFlight === slot.promise) inFlight = undefined;
			}
		})();
		slot.promise = promise;
		inFlight = promise;

		return promise;
	}

	function refreshInBackground(loader: () => Promise<CatalogFilterValues>): void {
		if (inFlight) return;

		detach(
			(async () => {
				try {
					await loadCoalesced(loader);
				} catch (error) {
					onRefreshError(error);
				}
			})(),
		);
	}

	async function getCatalogFilterOptions(loader: () => Promise<CatalogFilterValues>): Promise<CatalogFilterOptions> {
		if (enabled && entry) {
			const ageMs = now() - entry.computedAt;
			// A settings write (e.g. the new-content window) moves the revision; the
			// entry then refreshes like a forced-stale one instead of serving to TTL.
			const revisionStale = entry.settingsRevision !== settingsRevision();
			if (!(entry.forcedStale || revisionStale) && ageMs < ttlMs) return toOptions(entry);
			if (ageMs < maxStaleMs) {
				refreshInBackground(loader);

				return toOptions(entry);
			}
		}

		const freshEntry = await loadCoalesced(loader);

		return toOptions(freshEntry);
	}

	function markStale(): void {
		generation++;
		if (entry) entry.forcedStale = true;
	}

	function clear(): void {
		entry = undefined;
		inFlight = undefined;
		generation++;
	}

	return { getCatalogFilterOptions, markStale, clear };
}

export const catalogFilterOptionsCache = createCatalogFilterOptionsCache({
	enabled: env.REELVAULT_BENCH_DISABLE_CACHES !== "true",
});

/** Marks the global values stale after a catalog or library write; the next read refreshes them in the background. */
export function markCatalogFilterValuesStale(): void {
	catalogFilterOptionsCache.markStale();
}

/** Drops the singleton entry outright — for test isolation, where a fresh database must not see the previous test's values. */
export function clearCatalogFilterOptionsCache(): void {
	catalogFilterOptionsCache.clear();
}
