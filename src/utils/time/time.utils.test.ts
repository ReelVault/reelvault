import { describe, expect, test } from "bun:test";

import { checkProperty, custom } from "../../../tests/helpers/property.helper";
import { parseColonSeparatedSeconds, parseDateRangeBound, utcDayBounds } from "./time.utils";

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

test("a date-only bound covers exactly its whole UTC day", () => {
	const DAY_MS = 86_400_000;

	checkProperty(
		custom((random) => Math.floor(random() * 4_000_000_000_000)),
		(epochMs) => {
			const day = new Date(epochMs).toISOString().slice(0, 10);
			const dayStart = Date.parse(`${day}T00:00:00.000Z`);
			const from = parseDateRangeBound(day, "from").getTime();
			const to = parseDateRangeBound(day, "to").getTime();

			expect(from).toBe(dayStart);
			expect(to).toBe(dayStart + DAY_MS - 1);

			const instant = dayStart + (epochMs % DAY_MS);
			expect(instant).toBeGreaterThanOrEqual(from);
			expect(instant).toBeLessThanOrEqual(to);
		},
	);
});

test("UTC day bounds contain the timestamp and agree with the date-only range bounds", () => {
	const DAY_MS = 86_400_000;

	checkProperty(
		custom((random) => Math.floor(random() * 2_000_000_000_000)),
		(epochMs) => {
			const date = new Date(epochMs);
			const { start, end } = utcDayBounds(date);
			const day = date.toISOString().slice(0, 10);
			const dayStart = Date.parse(`${day}T00:00:00.000Z`);

			expect(start.getTime()).toBeLessThanOrEqual(epochMs);
			expect(epochMs).toBeLessThan(end.getTime());
			expect(end.getTime() - start.getTime()).toBe(DAY_MS);
			expect(start.toISOString().slice(0, 10)).toBe(day);
			expect(start.getTime()).toBe(dayStart);
			expect(end.getTime() - 1).toBe(dayStart + DAY_MS - 1);
		},
	);
});
