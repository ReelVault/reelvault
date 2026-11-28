import { beforeEach, describe, expect, test } from "bun:test";
import { systemSettingsStore } from "@/config/system-settings.store";
import { buildAdminPagination, buildPageResponse, parsePagination } from "@/integrations/drizzle-orm/query/pagination.utils";

describe("QueryPagination", () => {
	// The default page size is process-wide settings state; other files may have overridden it.
	beforeEach(() => {
		systemSettingsStore.clearRuntimeValues();
	});

	test("clamps page and limit to configured bounds", () => {
		expect(parsePagination({ page: 200_000, limit: 9999 })).toEqual({
			page: 100_000,
			limit: 500,
			offset: 49_999_500,
		});
	});

	test("raises a page or limit below one back to one", () => {
		expect(parsePagination({ page: -3, limit: 0 })).toEqual({ page: 1, limit: 1, offset: 0 });
	});

	test("uses safe defaults", () => {
		expect(parsePagination({})).toEqual({ page: 1, limit: 20, offset: 0 });
	});

	test("reports zero pages and no successor for an empty admin result", () => {
		expect(buildAdminPagination({ total: 0, page: 1, limit: 50 })).toEqual({
			page: 1,
			limit: 50,
			total: 0,
			totalPages: 0,
			hasMore: false,
		});
	});

	test("counts a partial last page as a page with a successor", () => {
		expect(buildAdminPagination({ total: 101, page: 1, limit: 50 })).toEqual({
			page: 1,
			limit: 50,
			total: 101,
			totalPages: 3,
			hasMore: true,
		});
	});
});

describe("buildPageResponse", () => {
	test("reports a successor page while the current page is before the last", () => {
		expect(buildPageResponse({ total: 101, pagination: { page: 1, limit: 50, offset: 0 }, data: ["first"] })).toEqual({
			page: 1,
			limit: 50,
			total: 101,
			totalPages: 3,
			data: ["first"],
			hasMore: true,
		});
	});

	test("reports no successor on the last page", () => {
		expect(buildPageResponse({ total: 101, pagination: { page: 3, limit: 50, offset: 100 }, data: ["last"] })).toEqual({
			page: 3,
			limit: 50,
			total: 101,
			totalPages: 3,
			data: ["last"],
			hasMore: false,
		});
	});

	test("reports no successor for an empty result", () => {
		expect(buildPageResponse({ total: 0, pagination: { page: 1, limit: 20, offset: 0 }, data: [] })).toEqual({
			page: 1,
			limit: 20,
			total: 0,
			totalPages: 0,
			data: [],
			hasMore: false,
		});
	});
});
