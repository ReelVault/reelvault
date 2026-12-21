import { beforeEach, describe, expect, test } from "bun:test";

import { type CatalogFilterOptionsCache, type CatalogFilterValues, createCatalogFilterOptionsCache } from "./catalog-filter-options.cache";

const TTL_MS = 60_000;
const MAX_STALE_MS = 120_000;
// 2023-11-14T22:13:20.000Z — a fixed computation instant, so updatedAt expectations are literals.
const COMPUTED_AT_MS = 1_700_000_000_000;

const FIRST_VALUES: CatalogFilterValues = {
	genres: [{ value: "action", label: "Action", count: 3 }],
	libraries: [{ id: "lib-1", name: "Films", count: 10 }],
	years: { min: 1999, max: 2020 },
	decades: [1990, 2000, 2010, 2020],
	resolutions: [{ value: "1080p", count: 5 }],
	hdr: [{ value: "sdr", label: "SDR", count: 2 }],
	videoCodecs: [{ value: "h264", count: 4 }],
	audioCodecs: [{ value: "aac", count: 4 }],
	audioLanguages: [{ value: "eng", count: 4 }],
	subtitleLanguages: [{ value: "eng", count: 1 }],
	statuses: [{ value: "Released", count: 3 }],
	ratings: { min: 5, max: 9 },
};

const SECOND_VALUES: CatalogFilterValues = {
	genres: [{ value: "drama", label: "Drama", count: 7 }],
	libraries: [{ id: "lib-1", name: "Renamed Films", count: 11 }],
	years: { min: 1998, max: 2021 },
	decades: [1990, 2000, 2010, 2020],
	resolutions: [{ value: "2160p", count: 6 }],
	hdr: [{ value: "hdr10", label: "HDR10", count: 3 }],
	videoCodecs: [{ value: "hevc", count: 5 }],
	audioCodecs: [{ value: "flac", count: 5 }],
	audioLanguages: [{ value: "de", count: 5 }],
	subtitleLanguages: [{ value: "de", count: 2 }],
	statuses: [{ value: "Ended", count: 7 }],
	ratings: { min: 4, max: 10 },
};

let cache: CatalogFilterOptionsCache;
let nowMs: number;
let refreshErrors: unknown[];

beforeEach(() => {
	nowMs = COMPUTED_AT_MS;
	refreshErrors = [];
	cache = createCatalogFilterOptionsCache({
		ttlMs: TTL_MS,
		maxStaleMs: MAX_STALE_MS,
		now: () => nowMs,
		onRefreshError: (error) => {
			refreshErrors.push(error);
		},
	});
});

/** A loader that computes FIRST_VALUES once and SECOND_VALUES on every later call. */
function sequenceLoader() {
	let calls = 0;
	const loader = (): Promise<CatalogFilterValues> => {
		calls++;
		if (calls === 1) return Promise.resolve(FIRST_VALUES);

		return Promise.resolve(SECOND_VALUES);
	};

	return { loader, calls: () => calls };
}

async function flushBackgroundRefresh(): Promise<void> {
	await Bun.sleep(0);
	await Bun.sleep(0);
}

describe("catalog filter options cache", () => {
	test("serves the computed values to a second reader without computing them again", async () => {
		const { loader, calls } = sequenceLoader();

		await cache.getCatalogFilterOptions(loader);
		nowMs = COMPUTED_AT_MS + 30_000;
		const served = await cache.getCatalogFilterOptions(loader);

		expect(served.genres).toEqual([{ value: "action", label: "Action", count: 3 }]);
		expect(calls()).toBe(1);
	});

	test("computes the values once for concurrent readers on a cold cache", async () => {
		const { loader, calls } = sequenceLoader();

		const served = await Promise.all([
			cache.getCatalogFilterOptions(loader),
			cache.getCatalogFilterOptions(loader),
			cache.getCatalogFilterOptions(loader),
		]);

		// One shared computation for all three readers is the invariant this title names.
		expect(calls()).toBe(1);
		expect(served.map((options) => options.genres)).toEqual([
			[{ value: "action", label: "Action", count: 3 }],
			[{ value: "action", label: "Action", count: 3 }],
			[{ value: "action", label: "Action", count: 3 }],
		]);
	});

	test("reports updatedAt as the computation time when the values are served later", async () => {
		const { loader } = sequenceLoader();

		await cache.getCatalogFilterOptions(loader);
		nowMs = COMPUTED_AT_MS + 30_000;
		const served = await cache.getCatalogFilterOptions(loader);

		expect(served.updatedAt).toBe("2023-11-14T22:13:20.000Z");
		expect(served.genres).toEqual([{ value: "action", label: "Action", count: 3 }]);
	});
});

describe("catalog filter options cache stale refresh", () => {
	test("serves the stale values immediately and refreshes them once for concurrent readers", async () => {
		let calls = 0;
		let resolveRefresh: ((values: CatalogFilterValues) => void) | undefined;
		const loader = async (): Promise<CatalogFilterValues> => {
			calls++;
			if (calls === 1) return FIRST_VALUES;

			return await new Promise<CatalogFilterValues>((resolve) => {
				resolveRefresh = resolve;
			});
		};

		await cache.getCatalogFilterOptions(loader);
		nowMs = COMPUTED_AT_MS + TTL_MS + 1_000;
		const served = await Promise.all([
			cache.getCatalogFilterOptions(loader),
			cache.getCatalogFilterOptions(loader),
			cache.getCatalogFilterOptions(loader),
		]);

		// One coalesced background refresh for all three readers is the invariant this title names.
		expect(calls).toBe(2);
		expect(served.map((options) => options.genres)).toEqual([
			[{ value: "action", label: "Action", count: 3 }],
			[{ value: "action", label: "Action", count: 3 }],
			[{ value: "action", label: "Action", count: 3 }],
		]);

		if (!resolveRefresh) throw new Error("the background refresh never started");
		resolveRefresh(SECOND_VALUES);
		await flushBackgroundRefresh();
		const refreshed = await cache.getCatalogFilterOptions(loader);

		expect(refreshed.genres).toEqual([{ value: "drama", label: "Drama", count: 7 }]);
		expect(refreshed.updatedAt).toBe("2023-11-14T22:14:21.000Z");
		expect(calls).toBe(2);
	});

	test("marks the values stale so the next reader refreshes them in the background", async () => {
		const { loader, calls } = sequenceLoader();

		await cache.getCatalogFilterOptions(loader);
		cache.markStale();
		const served = await cache.getCatalogFilterOptions(loader);

		expect(served.genres).toEqual([{ value: "action", label: "Action", count: 3 }]);
		expect(served.libraries).toEqual([{ id: "lib-1", name: "Films", count: 10 }]);

		await flushBackgroundRefresh();
		const refreshed = await cache.getCatalogFilterOptions(loader);

		expect(refreshed.genres).toEqual([{ value: "drama", label: "Drama", count: 7 }]);
		expect(refreshed.libraries).toEqual([{ id: "lib-1", name: "Renamed Films", count: 11 }]);
		expect(calls()).toBe(2);
	});

	test("blocks on a fresh computation when the cached values are older than the maximum stale age", async () => {
		const { loader, calls } = sequenceLoader();

		await cache.getCatalogFilterOptions(loader);
		nowMs = COMPUTED_AT_MS + MAX_STALE_MS + 1;
		const served = await cache.getCatalogFilterOptions(loader);

		expect(served.genres).toEqual([{ value: "drama", label: "Drama", count: 7 }]);
		expect(served.updatedAt).toBe("2023-11-14T22:15:20.001Z");
		expect(calls()).toBe(2);
	});
});

describe("catalog filter options cache write races", () => {
	test("a blocking reader gets values computed after a write that landed during its load", async () => {
		let calls = 0;
		let releaseFirstLoad: ((values: CatalogFilterValues) => void) | undefined;
		const loader = (): Promise<CatalogFilterValues> => {
			calls++;
			if (calls === 1) {
				return new Promise<CatalogFilterValues>((resolve) => {
					releaseFirstLoad = resolve;
				});
			}

			return Promise.resolve(SECOND_VALUES);
		};

		const reading = cache.getCatalogFilterOptions(loader);
		await flushBackgroundRefresh();
		expect(calls).toBe(1);

		// The write lands while the first computation is still in flight.
		cache.markStale();
		if (!releaseFirstLoad) throw new Error("the first load never started");
		releaseFirstLoad(FIRST_VALUES);
		const served = await reading;

		// The retry reads after the invalidation, so the reader sees the post-write values.
		expect(served.genres).toEqual([{ value: "drama", label: "Drama", count: 7 }]);
		expect(calls).toBe(2);

		const again = await cache.getCatalogFilterOptions(loader);
		expect(again.genres).toEqual([{ value: "drama", label: "Drama", count: 7 }]);
		expect(calls).toBe(2);
	});

	test("keeps serving the stale values when the background refresh fails", async () => {
		const failure = new Error("catalog reader exploded");
		let calls = 0;
		const loader = (): Promise<CatalogFilterValues> => {
			calls++;
			if (calls === 1) return Promise.resolve(FIRST_VALUES);
			if (calls === 2) return Promise.reject(failure);

			return Promise.resolve(SECOND_VALUES);
		};

		await cache.getCatalogFilterOptions(loader);
		nowMs = COMPUTED_AT_MS + TTL_MS + 1_000;
		const served = await cache.getCatalogFilterOptions(loader);

		expect(served.genres).toEqual([{ value: "action", label: "Action", count: 3 }]);

		await flushBackgroundRefresh();

		expect(refreshErrors).toEqual([failure]);

		const retried = await cache.getCatalogFilterOptions(loader);

		expect(retried.genres).toEqual([{ value: "action", label: "Action", count: 3 }]);

		await flushBackgroundRefresh();
		const refreshed = await cache.getCatalogFilterOptions(loader);

		expect(refreshed.genres).toEqual([{ value: "drama", label: "Drama", count: 7 }]);
		expect(calls).toBe(3);
	});
});

describe("catalog filter options cache settings revision", () => {
	test("a settings write inside the TTL refreshes the values instead of serving them to the TTL", async () => {
		let revision = 3;
		let calls = 0;
		const loader = (): Promise<CatalogFilterValues> => {
			calls++;

			return Promise.resolve(calls === 1 ? FIRST_VALUES : SECOND_VALUES);
		};
		const revised = createCatalogFilterOptionsCache({
			ttlMs: TTL_MS,
			maxStaleMs: MAX_STALE_MS,
			now: () => nowMs,
			settingsRevision: () => revision,
			onRefreshError: (error) => refreshErrors.push(error),
		});

		await revised.getCatalogFilterOptions(loader);
		nowMs = COMPUTED_AT_MS + 30_000;
		const cached = await revised.getCatalogFilterOptions(loader);
		expect(cached.genres).toEqual([{ value: "action", label: "Action", count: 3 }]);
		expect(calls).toBe(1);

		revision++;
		const served = await revised.getCatalogFilterOptions(loader);
		expect(served.genres).toEqual([{ value: "action", label: "Action", count: 3 }]);

		await flushBackgroundRefresh();
		const refreshed = await revised.getCatalogFilterOptions(loader);

		expect(refreshed.genres).toEqual([{ value: "drama", label: "Drama", count: 7 }]);
		expect(calls).toBe(2);
	});
});
