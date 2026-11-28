import { describe, expect, test } from "bun:test";
import { WatchlistFiltersSchema, WatchlistSortingSchema } from "@reelvault/sdk/common";
import { checkQueryMapCompleteness } from "../../tests/helpers/filter-map.helper";
import { watchlistQueryMap } from "./watchlist.repository";

describe("watchlistQueryMap", () => {
	test("every declared watchlist filter and sort has a SQL handler", () => {
		const gaps = checkQueryMapCompleteness({
			filters: WatchlistFiltersSchema,
			sorting: WatchlistSortingSchema,
			queryMap: watchlistQueryMap,
		});

		expect(gaps).toEqual({ missingFilters: [], missingSorts: [], extraFilters: [], extraSorts: [] });
	});
});
