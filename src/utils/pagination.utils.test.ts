import { describe, expect, test } from "bun:test";
import { assertPaginationOffset, resolvePaginationInput } from "./pagination.utils";

describe("resolvePaginationInput", () => {
	test("clamps an oversized page to the server maximum", () => {
		expect(resolvePaginationInput("page", 200_000)).toBe(100_000);
	});

	test("clamps an oversized limit to the route maximum", () => {
		expect(resolvePaginationInput("limit", 999, { maxLimit: 100 })).toBe(100);
	});

	test("raises a page or limit below one back to one", () => {
		expect(resolvePaginationInput("page", -3)).toBe(1);
		expect(resolvePaginationInput("limit", 0, { maxLimit: 100 })).toBe(1);
	});

	test("uses the route defaults when the value is missing", () => {
		expect(resolvePaginationInput("page", undefined, { defaultPage: 3 })).toBe(3);
		expect(resolvePaginationInput("limit", undefined, { defaultLimit: 25, maxLimit: 100 })).toBe(25);
	});
});

describe("assertPaginationOffset", () => {
	test("refuses an offset one row past the ceiling with the stable validation code", () => {
		let error: unknown;
		try {
			assertPaginationOffset(10_001);
		} catch (error_) {
			error = error_;
		}

		expect(error).toMatchObject({
			category: "validation",
			code: "validation.pagination_offset_exceeded",
			params: { offset: 10_001, maxOffset: 10_000 },
		});
	});
});
