import { expect, test } from "bun:test";
import { releaseYear } from "./normalize.utils";

test("keeps a positive year from an ISO date", () => {
	expect(releaseYear("2024-05-01")).toBe(2024);
	expect(releaseYear(null)).toBeUndefined();
	expect(releaseYear("not-a-date")).toBeUndefined();
});

test("applies an inclusive plausible-year floor", () => {
	expect(releaseYear("1800-01-01")).toBe(1800);
	expect(releaseYear("1800-01-01", { minYear: 1801 })).toBeUndefined();
	expect(releaseYear("1801-01-01", { minYear: 1801 })).toBe(1801);
});
