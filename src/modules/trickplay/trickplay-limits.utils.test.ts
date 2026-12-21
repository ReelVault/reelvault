import { describe, expect, test } from "bun:test";

import { scaleTrickplayConcurrency } from "./trickplay-limits.utils";

describe("scaleTrickplayConcurrency", () => {
	test("keeps the host budget when the multiplier is one", () => {
		expect(scaleTrickplayConcurrency(4, 1)).toBe(4);
	});

	test("never scales a positive budget below one", () => {
		expect(scaleTrickplayConcurrency(2, 0.25)).toBe(1);
	});

	test("rounds a scaled budget to whole workers", () => {
		expect(scaleTrickplayConcurrency(3, 1.5)).toBe(5);
	});
});
