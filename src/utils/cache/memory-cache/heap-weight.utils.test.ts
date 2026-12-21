import { describe, expect, test } from "bun:test";

import { MemoryCache } from "@/utils/cache/memory.cache";

import { estimateJsonHeapBytes } from "./heap-weight.utils";

// Expected weights are hand-counted from the token constants: two bytes per
// code unit, four per string's quotes, ten per number token, two per comma
// or colon, four per brace pair, eight for null/true and ten for false.
describe("JSON heap weigh", () => {
	test.each([
		{ label: "null", value: null, bytes: 8 },
		{ label: "undefined", value: undefined, bytes: 0 },
		{ label: "true", value: true, bytes: 8 },
		{ label: "false", value: false, bytes: 10 },
		{ label: "a three-digit number", value: 603, bytes: 10 },
		{ label: "a fractional number", value: 8.8, bytes: 10 },
		{ label: "an empty string", value: "", bytes: 4 },
		{ label: "a plain string", value: "Drama", bytes: 14 },
		{ label: "a unicode string", value: "「深い」🎬", bytes: 16 },
		{ label: "an empty object", value: {}, bytes: 4 },
		{ label: "an empty array", value: [], bytes: 4 },
		{ label: "a mixed array", value: [1, "ab"], bytes: 24 },
		{ label: "an array hole and null", value: [undefined, null], bytes: 22 },
		{ label: "a single-entry object", value: { id: "603" }, bytes: 24 },
		{ label: "a nested object with an array", value: { a: 1, b: [true, null] }, bytes: 54 },
		{ label: "an object with an undefined entry", value: { a: undefined, b: 1 }, bytes: 22 },
		{ label: "empty nested structures", value: { o: {}, a: [] }, bytes: 30 },
	])("weighs $label at $bytes bytes", ({ value, bytes }) => {
		expect(estimateJsonHeapBytes(value)).toBe(bytes);
	});

	test("matches the serialized weigh on a provider details payload within five percent", () => {
		const payload = {
			provider: "tmdb",
			metadata: {
				externalId: "603",
				title: "The Example Film",
				overview: "Café 🎬 story",
				voteAverage: 8.8,
				voteCount: 2100000,
				genres: [{ id: "18", name: "Drama" }],
				cast: [{ id: "nm1", name: "Performer One", character: "Hero", role: "Acting", order: 0 }],
			},
		};

		// Hand-counted: metadata entries 36+52+52+38+34+74+186, six commas and
		// braces make 488; the root adds the provider entry and one comma: 550.
		expect(estimateJsonHeapBytes(payload)).toBe(550);
		expect(estimateJsonHeapBytes(payload) / (JSON.stringify(payload).length * 2)).toBeCloseTo(1, 1);
	});

	test("evicts the older equal-weight entry when an object follows a string of the same weight", () => {
		// Both shapes weigh 24 bytes: { id: "603" } and a ten-character string.
		const cache = new MemoryCache<unknown>({ ttlMs: -1, maxSize: -1, maxWeight: 24, weigh: estimateJsonHeapBytes });

		cache.set("string", "1234567890");
		cache.set("object", { id: "603" });

		expect(cache.has("string")).toBe(false);
		expect(cache.get("object")).toEqual({ id: "603" });
	});

	test("evicts the older equal-weight entry when a string follows an object of the same weight", () => {
		const cache = new MemoryCache<unknown>({ ttlMs: -1, maxSize: -1, maxWeight: 24, weigh: estimateJsonHeapBytes });

		cache.set("object", { id: "603" });
		cache.set("string", "1234567890");

		expect(cache.has("object")).toBe(false);
		expect(cache.get("string")).toBe("1234567890");
	});
});
