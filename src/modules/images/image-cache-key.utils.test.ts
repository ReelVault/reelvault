import { describe, expect, test } from "bun:test";

import {
	buildDerivedVariantCacheKey,
	buildImageCacheKey,
	getRegisteredImageIdFromCacheKey,
	selectParentVariantWidth,
} from "./image-cache-key.utils";

const SOURCE_PATH = "/images/source.png";
const OPTIONS = { width: 1000, height: 256, quality: 85 };
const VERSION = "123-456";

describe("buildImageCacheKey", () => {
	test("builds the filename from a registered image id and the variant", () => {
		expect(buildImageCacheKey("img-42", SOURCE_PATH, OPTIONS, VERSION)).toBe("img-42_1000_256_85_123-456.webp");
	});

	test("derives a source-prefixed id from the first 16 hex digits of the source path hash", () => {
		// sha1("/images/source.png") = 7889e639c4a57a6702a71fd6a9d5a7cc6da3587e
		expect(buildImageCacheKey(undefined, SOURCE_PATH, OPTIONS, VERSION)).toBe("src_7889e639c4a57a67_1000_256_85_123-456.webp");
	});

	test("encodes a missing height as zero in the filename", () => {
		expect(buildImageCacheKey("img-42", SOURCE_PATH, { width: 640, height: null, quality: 75 }, "v2")).toBe("img-42_640_0_75_v2.webp");
	});
});

describe("selectParentVariantWidth", () => {
	test.each([
		// No variant cached: every request encodes from the original.
		[100, [], null],
		[300, [], null],
		[600, [], null],
		[1000, [], null],
		[1500, [], null],
		// Only a 300w variant cached: it covers requests up to 300w only.
		[100, [300], 300],
		[300, [300], 300],
		[600, [300], null],
		[1000, [300], null],
		[1500, [300], null],
		// Only a 600w variant cached.
		[100, [600], 600],
		[300, [600], 600],
		[600, [600], 600],
		[1000, [600], null],
		[1500, [600], null],
		// Only a 1000w variant cached.
		[100, [1000], 1000],
		[300, [1000], 1000],
		[600, [1000], 1000],
		[1000, [1000], 1000],
		[1500, [1000], null],
		// Several variants cached: the smallest covering width wins.
		[100, [300, 600, 1000], 300],
		[300, [300, 600, 1000], 300],
		[600, [300, 600, 1000], 600],
		[1000, [300, 600, 1000], 1000],
		[1500, [300, 600, 1000], null],
		// Order of the available widths does not matter.
		[300, [1000, 300, 600], 300],
		[600, [1000, 600], 600],
	])("requested %i with available %j picks %s", (requested, available, expected) => {
		expect(selectParentVariantWidth(requested, available)).toBe(expected);
	});
});

describe("buildDerivedVariantCacheKey", () => {
	test("suffixes the plain key with the parent width", () => {
		expect(buildDerivedVariantCacheKey("img-42_640_0_85_v1.webp", 1000)).toBe("img-42_640_0_85_v1_from1000.webp");
	});

	test("keeps the registered image id as the first filename segment", () => {
		expect(getRegisteredImageIdFromCacheKey(buildDerivedVariantCacheKey("img-42_640_0_85_v1.webp", 1000))).toBe("img-42");
	});
});

describe("getRegisteredImageIdFromCacheKey", () => {
	test("reads the registered id from a cache filename", () => {
		expect(getRegisteredImageIdFromCacheKey("img-42_1000_256_85_123-456.webp")).toBe("img-42");
	});

	test("returns null for a source-derived cache entry", () => {
		expect(getRegisteredImageIdFromCacheKey("src_7889e639c4a57a67_1000_256_85_123-456.webp")).toBeNull();
	});
});
