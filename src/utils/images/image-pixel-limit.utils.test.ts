import { describe, expect, test } from "bun:test";

import { maxInputPixelsForRam } from "./image-pixel-limit.utils";

const GIB_KIB = 1024 * 1024;

describe("image decode ceiling by installed RAM", () => {
	test.each([
		{ ramGib: 1, pixels: 12_000_000 },
		{ ramGib: 4, pixels: 20_000_000 },
		{ ramGib: 6, pixels: 30_000_000 },
		{ ramGib: 8, pixels: 40_000_000 },
		{ ramGib: 64, pixels: 40_000_000 },
	])("allows $pixels pixels on a machine with $ramGib GiB", ({ ramGib, pixels }) => {
		expect(maxInputPixelsForRam(ramGib * GIB_KIB)).toBe(pixels);
	});

	test("a 16 megapixel photo fits on a 16 GiB server", () => {
		expect(maxInputPixelsForRam(16 * GIB_KIB)).toBeGreaterThanOrEqual(4000 * 4000);
	});
});
