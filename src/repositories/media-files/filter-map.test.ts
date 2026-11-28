import { describe, expect, test } from "bun:test";
import { MediaFileFiltersSchema, MediaFileSortingSchema } from "@reelvault/sdk/common";
import { checkQueryMapCompleteness } from "../../../tests/helpers/filter-map.helper";
import { mediaFileQueryMap } from "./shared.utils";

describe("mediaFileQueryMap", () => {
	test("leaves no media-file filter or sort key without a query-map entry", () => {
		expect(
			checkQueryMapCompleteness({ filters: MediaFileFiltersSchema, sorting: MediaFileSortingSchema, queryMap: mediaFileQueryMap }),
		).toEqual({ missingFilters: [], missingSorts: [], extraFilters: [], extraSorts: [] });
	});
});
