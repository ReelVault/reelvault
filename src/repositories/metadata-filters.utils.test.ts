import { describe, expect, test } from "bun:test";
import { MetadataFiltersSchema, MetadataSortingSchema } from "@reelvault/sdk/common";
import { checkQueryMapCompleteness } from "../../tests/helpers/filter-map.helper";
import { metadataQueryMap } from "./metadata-filters.utils";

describe("metadataQueryMap", () => {
	test("leaves no metadata filter or sort key without a query-map entry", () => {
		expect(
			checkQueryMapCompleteness({ filters: MetadataFiltersSchema, sorting: MetadataSortingSchema, queryMap: metadataQueryMap }),
		).toEqual({ missingFilters: [], missingSorts: [], extraFilters: [], extraSorts: [] });
	});
});
