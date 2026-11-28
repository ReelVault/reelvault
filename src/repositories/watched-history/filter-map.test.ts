import { describe, expect, test } from "bun:test";
import { WatchedHistoryFiltersSchema, WatchedHistorySortingSchema } from "@reelvault/sdk/common";
import { checkQueryMapCompleteness } from "../../../tests/helpers/filter-map.helper";
import { watchedHistoryQueryMap } from "./listing.reader";

describe("watchedHistoryQueryMap", () => {
	test("every declared watched-history filter and sort has a SQL handler", () => {
		const gaps = checkQueryMapCompleteness({
			filters: WatchedHistoryFiltersSchema,
			sorting: WatchedHistorySortingSchema,
			queryMap: watchedHistoryQueryMap,
		});

		expect(gaps).toEqual({ missingFilters: [], missingSorts: [], extraFilters: [], extraSorts: [] });
	});
});
