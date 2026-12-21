import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import { systemSettingsStore } from "@/config/system-settings.store";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { createPageResponse, parsePagination } from "@/integrations/drizzle-orm/query/pagination.utils";

describe("QueryPagination", () => {
	// The default page size is process-wide settings state; other files may have overridden it.
	beforeEach(() => {
		systemSettingsStore.clearRuntimeValues();
	});

	test("refuses a composite offset past the ceiling before opening a database client", () => {
		// The guard is the invariant: a rejected page must not reach SQL at all.
		const getClient = spyOn(databaseFactory, "getClient").mockImplementation(() => {
			throw new Error("a rejected offset opened the database");
		});
		let error: unknown;
		try {
			parsePagination({ page: 200_000, limit: 9999 });
		} catch (error_) {
			error = error_;
		}
		try {
			expect(error).toMatchObject({
				category: "validation",
				code: "validation.pagination_offset_exceeded",
				params: { offset: 49_999_500, maxOffset: 10_000 },
			});
			expect(getClient).not.toHaveBeenCalled();
		} finally {
			getClient.mockRestore();
		}
	});

	test("accepts the exact ceiling at both the widest and the narrowest limit", () => {
		expect(parsePagination({ page: 21, limit: 500 })).toEqual({ page: 21, limit: 500, offset: 10_000 });
		expect(parsePagination({ page: 10_001, limit: 1 })).toEqual({ page: 10_001, limit: 1, offset: 10_000 });
	});

	test("refuses the first offset one row past the ceiling", () => {
		let error: unknown;
		try {
			parsePagination({ page: 10_002, limit: 1 });
		} catch (error_) {
			error = error_;
		}

		expect(error).toMatchObject({ category: "validation", code: "validation.pagination_offset_exceeded" });
	});

	test("wires the resolver clamp into parsePagination", () => {
		expect(parsePagination({ page: -3 })).toEqual({ page: 1, limit: 20, offset: 0 });
	});

	test("uses safe defaults", () => {
		expect(parsePagination({})).toEqual({ page: 1, limit: 20, offset: 0 });
	});

	test("reports zero pages and no successor for an empty admin result", () => {
		expect(createPageResponse({ total: 0, pagination: { page: 1, limit: 50, offset: 0 } })).toEqual({
			page: 1,
			limit: 50,
			total: 0,
			totalPages: 0,
			hasMore: false,
		});
	});

	test("counts a partial last page as a page with a successor", () => {
		expect(createPageResponse({ total: 101, pagination: { page: 1, limit: 50, offset: 0 } })).toEqual({
			page: 1,
			limit: 50,
			total: 101,
			totalPages: 3,
			hasMore: true,
		});
	});
});

describe("createPageResponse", () => {
	test("reports a successor page while the current page is before the last", () => {
		expect(createPageResponse({ total: 101, pagination: { page: 1, limit: 50, offset: 0 }, data: ["first"] })).toEqual({
			page: 1,
			limit: 50,
			total: 101,
			totalPages: 3,
			data: ["first"],
			hasMore: true,
		});
	});

	test("reports no successor on the last page", () => {
		expect(createPageResponse({ total: 101, pagination: { page: 3, limit: 50, offset: 100 }, data: ["last"] })).toEqual({
			page: 3,
			limit: 50,
			total: 101,
			totalPages: 3,
			data: ["last"],
			hasMore: false,
		});
	});

	test("reports no successor for an empty result", () => {
		expect(createPageResponse({ total: 0, pagination: { page: 1, limit: 20, offset: 0 }, data: [] })).toEqual({
			page: 1,
			limit: 20,
			total: 0,
			totalPages: 0,
			data: [],
			hasMore: false,
		});
	});

	test("keeps the wire key order of both page shapes", () => {
		// The page object is serialized as-is: meta keys first, then data, then hasMore.
		expect(JSON.stringify(createPageResponse({ total: 101, pagination: { page: 1, limit: 50, offset: 0 }, data: ["a"] }))).toBe(
			'{"page":1,"limit":50,"total":101,"totalPages":3,"data":["a"],"hasMore":true}',
		);
		expect(JSON.stringify(createPageResponse({ total: 0, pagination: { page: 1, limit: 20, offset: 0 } }))).toBe(
			'{"page":1,"limit":20,"total":0,"totalPages":0,"hasMore":false}',
		);
	});
});
