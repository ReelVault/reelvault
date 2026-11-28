import { describe, expect, test } from "bun:test";
import {
	CompanyFiltersSchema,
	CompanySortingSchema,
	GenreFiltersSchema,
	GenreSortingSchema,
	KeywordFiltersSchema,
	KeywordSortingSchema,
} from "@reelvault/sdk/common";
import { checkQueryMapCompleteness } from "../../tests/helpers/filter-map.helper";
import { companyQueryMap } from "./companies.repository";
import { genreQueryMap } from "./genres.repository";
import { keywordQueryMap } from "./keywords.repository";

const noGaps = { missingFilters: [], missingSorts: [], extraFilters: [], extraSorts: [] };

describe("named entity query maps", () => {
	test("leaves no genre filter or sort key without a query-map entry", () => {
		expect(checkQueryMapCompleteness({ filters: GenreFiltersSchema, sorting: GenreSortingSchema, queryMap: genreQueryMap })).toEqual(
			noGaps,
		);
	});

	test("leaves no keyword filter or sort key without a query-map entry", () => {
		expect(checkQueryMapCompleteness({ filters: KeywordFiltersSchema, sorting: KeywordSortingSchema, queryMap: keywordQueryMap })).toEqual(
			noGaps,
		);
	});

	test("leaves no company filter or sort key without a query-map entry", () => {
		expect(checkQueryMapCompleteness({ filters: CompanyFiltersSchema, sorting: CompanySortingSchema, queryMap: companyQueryMap })).toEqual(
			noGaps,
		);
	});
});
