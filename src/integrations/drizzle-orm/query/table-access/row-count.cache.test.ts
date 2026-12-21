import { beforeEach, describe, expect, test } from "bun:test";

import { SystemResourcesService } from "@/config/system-resources.service";
import { MIB } from "@/utils/bytes/bytes.utils";

import { cachedCount, clearCountCache, countCacheBudgets, createCountCache, filterSignature } from "./row-count.cache";

describe("filterSignature", () => {
	const filterMap = { title: () => undefined, genre: () => undefined };

	test("keeps only the declared filter keys", () => {
		const signature = filterSignature({ title: "a", page: 2, limit: 20, sortBy: "title", fields: "id" }, filterMap);
		expect(signature).toEqual([["title", "a"]]);
	});

	test("drops undefined filters", () => {
		expect(filterSignature({ title: undefined, genre: "Drama" }, filterMap)).toEqual([["genre", "Drama"]]);
	});

	test("returns an empty signature for non-objects", () => {
		expect(filterSignature(undefined, filterMap)).toEqual([]);
		expect(filterSignature("nope", filterMap)).toEqual([]);
	});

	test("keeps the query-map key order and lets undeclared keys collide", () => {
		// The signature is the COUNT cache key: two requests that differ only in
		// pagination must share one count, and the pairs keep filterMap's order.
		const first = filterSignature({ page: 3, genre: "Drama", title: "x" }, filterMap);
		const second = filterSignature({ title: "x", page: 9, genre: "Drama" }, filterMap);

		expect(first).toEqual([
			["title", "x"],
			["genre", "Drama"],
		]);
		expect(second).toEqual(first);
	});
});

describe("cachedCount", () => {
	beforeEach(() => {
		clearCountCache();
	});

	test("runs one count for concurrent requests with the same filters", async () => {
		let runs = 0;
		const count = async () => {
			runs++;
			await Bun.sleep(5);

			return 42;
		};

		const totals = await Promise.all([
			cachedCount("dedupe-table", { status: "open" }, count),
			cachedCount("dedupe-table", { status: "open" }, count),
		]);

		expect(totals).toEqual([42, 42]);
		expect(runs).toBe(1);
	});

	test("answers a repeated count from the cache and counts again for other filters", async () => {
		const totals = [
			await cachedCount("filter-table", { status: "open" }, () => Promise.resolve(3)),
			await cachedCount("filter-table", { status: "open" }, () => Promise.resolve(99)),
			await cachedCount("filter-table", { status: "closed" }, () => Promise.resolve(7)),
		];

		expect(totals).toEqual([3, 3, 7]);
	});

	test("derives byte and entry budgets from installed memory", () => {
		const resources = (gib: number) => new SystemResourcesService({ totalMemoryKiB: () => gib * MIB });

		expect(countCacheBudgets(resources(1))).toEqual({ maxWeight: MIB, maxSize: 125 });
		expect(countCacheBudgets(resources(2))).toEqual({ maxWeight: 2 * MIB, maxSize: 250 });
		expect(countCacheBudgets(resources(8))).toEqual({ maxWeight: 8 * MIB, maxSize: 512 });
		expect(countCacheBudgets(resources(32))).toEqual({ maxWeight: 16 * MIB, maxSize: 2_000 });
	});

	test("evicts the oldest count once the byte budget is exceeded", async () => {
		const cache = createCountCache({ maxWeight: 200, maxSize: -1 });
		const count = async (value: number): Promise<number> => await Promise.resolve(value);

		await cachedCount("budget", { status: "a" }, () => count(1), cache);
		await cachedCount("budget", { status: "b" }, () => count(2), cache);
		await cachedCount("budget", { status: "c" }, () => count(3), cache);

		// Three 85-byte entries cannot fit in 200 bytes, so only the newest two remain.
		expect(cache.stats().entries).toBe(2);
		expect(cache.get('budget:{"status":"b"}')?.total).toBe(2);
		expect(cache.get('budget:{"status":"c"}')?.total).toBe(3);
		expect(await cachedCount("budget", { status: "a" }, () => count(9), cache)).toBe(9);
	});
});
