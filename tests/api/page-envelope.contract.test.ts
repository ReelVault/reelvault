import { describe, expect, test } from "bun:test";

import { createPageResponse } from "@/integrations/drizzle-orm/query/pagination.utils";

/**
 * One envelope contract for every paginated list: the single page factory
 * emits the same counters with rows (list routes) and without them (admin
 * meta). Expected values are literals — the fixtures state what
 * `page < totalPages` means for each case rather than recomputing it from
 * the response under test.
 */
interface PageFixture {
	total: number;
	page: number;
	limit: number;
	totalPages: number;
	hasMore: boolean;
}

const PAGE_FIXTURES: ReadonlyArray<PageFixture & { name: string }> = [
	{ name: "first of three pages", total: 101, page: 1, limit: 50, totalPages: 3, hasMore: true },
	{ name: "middle of three pages", total: 101, page: 2, limit: 50, totalPages: 3, hasMore: true },
	{ name: "last of three pages", total: 101, page: 3, limit: 50, totalPages: 3, hasMore: false },
	{ name: "empty result", total: 0, page: 1, limit: 20, totalPages: 0, hasMore: false },
	{ name: "page past the end", total: 5, page: 4, limit: 2, totalPages: 3, hasMore: false },
];

describe("page envelope contract", () => {
	for (const fixture of PAGE_FIXTURES) {
		test(`${fixture.name}: createPageResponse emits a boolean hasMore matching the page count, with and without rows`, () => {
			const pagination = { page: fixture.page, limit: fixture.limit, offset: (fixture.page - 1) * fixture.limit };

			expect(createPageResponse({ total: fixture.total, pagination, data: ["row"] })).toEqual({
				page: fixture.page,
				limit: fixture.limit,
				total: fixture.total,
				totalPages: fixture.totalPages,
				data: ["row"],
				hasMore: fixture.hasMore,
			});
			expect(createPageResponse({ total: fixture.total, pagination })).toEqual({
				page: fixture.page,
				limit: fixture.limit,
				total: fixture.total,
				totalPages: fixture.totalPages,
				hasMore: fixture.hasMore,
			});
		});
	}
});
