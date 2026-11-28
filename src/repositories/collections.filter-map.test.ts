import { describe, expect, test } from "bun:test";
import { CollectionFiltersSchema, CollectionSortingSchema } from "@reelvault/sdk/common";
import { checkQueryMapCompleteness } from "../../tests/helpers/filter-map.helper";
import { collectionQueryMap } from "./collections.repository";

describe("collectionQueryMap", () => {
	test("leaves no collection filter or sort key without a query-map entry", () => {
		expect(
			checkQueryMapCompleteness({ filters: CollectionFiltersSchema, sorting: CollectionSortingSchema, queryMap: collectionQueryMap }),
		).toEqual({ missingFilters: [], missingSorts: [], extraFilters: [], extraSorts: [] });
	});
});
