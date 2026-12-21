import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { buildDistribution } from "./analytics.reader";

const spies: Array<{ mockRestore(): void }> = [];

afterEach(() => {
	for (const spy of spies.splice(0)) spy.mockRestore();
});

describe("watched-history analytics distribution", () => {
	test("sorts the merged groups in the one array built from the values iterator", () => {
		const groups = new Map([
			[1, { dayOfWeek: 2, hour: 5, day: "2026-01-06", dayNumber: 10, seconds: 60, playCount: 1 }],
			[2, { dayOfWeek: 1, hour: 9, day: "2026-01-05", dayNumber: 9, seconds: 120, playCount: 2 }],
		]);
		const sortSpy = spyOn(Array.prototype, "sort");
		const toSortedSpy = spyOn(Array.prototype, "toSorted");
		spies.push(sortSpy, toSortedSpy);

		const result = buildDistribution(groups);
		const sortCalls = sortSpy.mock.calls.length;
		const toSortedCalls = toSortedSpy.mock.calls.length;
		for (const spy of spies.splice(0)) spy.mockRestore();

		expect(result.hourlyRows).toEqual([
			{ dayOfWeek: 1, hour: 9, minutes: 2 },
			{ dayOfWeek: 2, hour: 5, minutes: 1 },
		]);
		expect(result.dailyRows).toEqual([
			{ day: "2026-01-05", minutes: 2, playCount: 2 },
			{ day: "2026-01-06", minutes: 1, playCount: 1 },
		]);
		// One in-place sort of the groups array; the only remaining toSorted is the daily-rows ordering.
		expect(sortCalls).toBe(1);
		expect(toSortedCalls).toBe(1);
	});
});
