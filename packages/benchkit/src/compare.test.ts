import { describe, expect, test } from "bun:test";

import { compareVariants } from "./compare.utils";

describe("compareVariants", () => {
	test("declares the clearly faster variant with non-overlapping intervals", () => {
		const outcome = compareVariants(
			"loop",
			[
				{
					name: "slow",
					fn: () => {
						let total = 0;
						for (let index = 0; index < 20_000; index++) total += index;

						return total;
					},
				},
				{ name: "fast", fn: () => 1 },
			],
			{ iterations: 40 },
		);
		const fast = outcome.variants.find((variant) => variant.name === "fast");
		const slow = outcome.variants.find((variant) => variant.name === "slow");
		expect(outcome.winner).toBe("fast");
		expect(fast?.ciHighNs).toBeLessThan(slow?.ciLowNs ?? Number.POSITIVE_INFINITY);
	});

	test("a failed equality check suppresses the winner", () => {
		const outcome = compareVariants(
			"mismatch",
			[
				{ name: "a", fn: () => 1 },
				{ name: "b", fn: () => 2 },
			],
			{ equal: (left, right) => left === right, iterations: 20 },
		);
		expect(outcome.equalOk).toBe(false);
		expect(outcome.winner).toBe("");
	});

	test("zero rounds have no winner", () => {
		const outcome = compareVariants("empty", [{ name: "a", fn: () => 1 }], { iterations: 0 });
		expect(outcome.winner).toBe("");
	});
});
