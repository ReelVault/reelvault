import { describe, expect, test } from "bun:test";
import { parseColonSeparatedSeconds, parseDateRangeBound } from "./time.utils";

describe("parseDateRangeBound", () => {
	test("expands date-only bounds to the whole UTC day", () => {
		expect(parseDateRangeBound("2025-03-05", "from").toISOString()).toBe("2025-03-05T00:00:00.000Z");
		expect(parseDateRangeBound("2025-03-05", "to").toISOString()).toBe("2025-03-05T23:59:59.999Z");
	});

	test("keeps timestamp bounds exact", () => {
		expect(parseDateRangeBound("2025-03-05T20:00:00Z", "to").toISOString()).toBe("2025-03-05T20:00:00.000Z");
	});

	test("returns an invalid date for an impossible day", () => {
		expect(Number.isNaN(parseDateRangeBound("2025-02-30", "to").getTime())).toBe(true);
	});
});

describe("parseColonSeparatedSeconds", () => {
	test("parses HH:MM:SS.mmm and plain second timestamps", () => {
		expect(parseColonSeparatedSeconds("00:00:00.000")).toBe(0);
		expect(parseColonSeparatedSeconds("00:01:30.000")).toBe(90);
		expect(parseColonSeparatedSeconds("01:02:03.500")).toBe(3723.5);
		expect(parseColonSeparatedSeconds("95.5")).toBe(95.5);
	});

	test("yields NaN for text that is not a timestamp", () => {
		expect(parseColonSeparatedSeconds("not-a-time")).toBeNaN();
		expect(parseColonSeparatedSeconds("")).toBeNaN();
		expect(parseColonSeparatedSeconds("01:invalid:00")).toBeNaN();
	});
});
