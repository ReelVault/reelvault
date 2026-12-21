import { describe, expect, test } from "bun:test";

import { checkProperty, custom } from "../../../tests/helpers/property.helper";
import { assertPaginationMode, assertPaginationOffset, resolvePaginationInput } from "./pagination.utils";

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

	test("refuses a non-finite page or limit with the stable validation code", () => {
		for (const field of ["page", "limit"] as const) {
			for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
				expect(() => resolvePaginationInput(field, value)).toThrow(
					expect.objectContaining({ category: "validation", code: "validation.pagination_not_finite" }),
				);
			}
		}
	});

	test("refuses a non-finite default or limit bound with the stable validation code", () => {
		for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
			expect(() => resolvePaginationInput("page", undefined, { defaultPage: value })).toThrow(
				expect.objectContaining({ category: "validation", code: "validation.pagination_not_finite" }),
			);
			expect(() => resolvePaginationInput("limit", undefined, { defaultLimit: value })).toThrow(
				expect.objectContaining({ category: "validation", code: "validation.pagination_not_finite" }),
			);
			expect(() => resolvePaginationInput("limit", 10, { maxLimit: value })).toThrow(
				expect.objectContaining({ category: "validation", code: "validation.pagination_not_finite" }),
			);
		}
	});

	test("ignores a non-finite default an explicit value replaces", () => {
		expect(resolvePaginationInput("page", 3, { defaultPage: Number.NaN })).toBe(3);
		expect(resolvePaginationInput("limit", 10, { defaultLimit: Number.NaN, maxLimit: 100 })).toBe(10);
	});

	test("uses the route defaults when the value is missing", () => {
		expect(resolvePaginationInput("page", undefined, { defaultPage: 3 })).toBe(3);
		expect(resolvePaginationInput("limit", undefined, { defaultLimit: 25, maxLimit: 100 })).toBe(25);
	});
});

describe("assertPaginationMode", () => {
	test("refuses a non-finite page with the stable validation code, cursor or not", () => {
		for (const page of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
			expect(() => assertPaginationMode({ cursor: "cursor-value", page })).toThrow(
				expect.objectContaining({ category: "validation", code: "validation.pagination_not_finite" }),
			);
			expect(() => assertPaginationMode({ page })).toThrow(
				expect.objectContaining({ category: "validation", code: "validation.pagination_not_finite" }),
			);
		}
	});
});

describe("assertPaginationOffset", () => {
	test("refuses a non-finite offset with the stable validation code", () => {
		for (const offset of [Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(() => assertPaginationOffset(offset)).toThrow(
				expect.objectContaining({ category: "validation", code: "validation.pagination_not_finite" }),
			);
		}
	});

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

function expectedResolved(field: "page" | "limit", value: number, maxLimit: number): number {
	const max = field === "page" ? 100_000 : maxLimit;
	if (value < 1) return 1;
	if (value > max) return max;

	return value;
}

test("a resolved page or limit is the value itself inside its bounds, and the bound outside", () => {
	checkProperty(
		custom((random) => ({
			field: random() < 0.5 ? ("page" as const) : ("limit" as const),
			value: Math.floor(random() * 2_000_000) - 1_000_000,
			maxLimit: 1 + Math.floor(random() * 500),
		})),
		({ field, value, maxLimit }) => {
			const resolved = resolvePaginationInput(field, value, { maxLimit });

			expect(resolved).toBe(expectedResolved(field, value, maxLimit));
		},
	);
});

test("cursor and page conflict exactly when a cursor meets a page past the first", () => {
	checkProperty(
		custom((random) => ({
			cursor: [undefined, "", "cursor"][Math.floor(random() * 3)],
			page: [undefined, 0, 1, 2, 100_000][Math.floor(random() * 5)],
		})),
		({ cursor, page }) => {
			const conflicts = Boolean(cursor) && (page ?? 1) > 1;
			let error: unknown;
			try {
				assertPaginationMode({ cursor, page });
			} catch (error_) {
				error = error_;
			}

			if (conflicts) expect(error).toMatchObject({ category: "validation", code: "validation.pagination_mode_conflict" });
			else expect(error).toBeUndefined();
		},
	);
});
