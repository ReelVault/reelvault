import { describe, expect, test } from "bun:test";

import { type RecommendationDocumentFrequency, RecommendationDocumentFrequencyBuilder } from "./recommendation-document-frequency.utils";
import type { RecommendationFeatureKind } from "./recommendation-feature.utils";

function buildDocumentFrequency(
	entries: ReadonlyArray<readonly [RecommendationFeatureKind, string, number]>,
): RecommendationDocumentFrequency {
	const builder = new RecommendationDocumentFrequencyBuilder();
	for (const [kind, id, df] of entries) builder.add(kind, id, df);

	return builder.build();
}

describe("recommendation document frequency", () => {
	test("returns the count of a unicode feature id under its kind", () => {
		const documentFrequency = buildDocumentFrequency([["genre", "genre-日本語🎬", 2]]);

		expect(documentFrequency.get("genre\u0000genre-日本語🎬")).toBe(2);
		expect(documentFrequency.size).toBe(1);
	});

	test("keeps the same id under different kinds separate", () => {
		const documentFrequency = buildDocumentFrequency([
			["cast", "shared-person", 3],
			["credit", "shared-person", 2],
		]);

		expect(documentFrequency.get("cast\u0000shared-person")).toBe(3);
		expect(documentFrequency.get("credit\u0000shared-person")).toBe(2);
		expect(documentFrequency.has("cast\u0000shared-person")).toBeTrue();
		expect(documentFrequency.has("genre\u0000shared-person")).toBeFalse();
	});

	test("keeps the last count when a feature is added twice", () => {
		const documentFrequency = buildDocumentFrequency([
			["keyword", "neo-noir", 1],
			["keyword", "neo-noir", 5],
		]);

		expect(documentFrequency.get("keyword\u0000neo-noir")).toBe(5);
		expect(documentFrequency.size).toBe(1);
	});

	test("keeps the last count when a duplicate arrives out of order", () => {
		const documentFrequency = buildDocumentFrequency([
			["genre", "genre-b", 1],
			["genre", "genre-a", 1],
			["genre", "genre-b", 5],
		]);

		expect(documentFrequency.get("genre\u0000genre-b")).toBe(5);
		expect(documentFrequency.size).toBe(2);
	});

	test("sorts features added out of order at build", () => {
		const documentFrequency = buildDocumentFrequency([
			["collection", "collection-b", 2],
			["genre", "genre-z", 1],
			["genre", "genre-a", 4],
		]);

		expect([...documentFrequency]).toEqual([
			["genre\u0000genre-a", 4],
			["genre\u0000genre-z", 1],
			["collection\u0000collection-b", 2],
		]);
	});

	test("drops a feature counted zero times", () => {
		const documentFrequency = buildDocumentFrequency([["genre", "genre-empty", 0]]);

		expect(documentFrequency.size).toBe(0);
		expect(documentFrequency.get("genre\u0000genre-empty")).toBeUndefined();
	});

	test("misses keys that carry no known kind", () => {
		const documentFrequency = buildDocumentFrequency([["genre", "genre-drama", 4]]);

		expect(documentFrequency.get("genre-drama")).toBeUndefined();
		expect(documentFrequency.get("director\u0000genre-drama")).toBeUndefined();
	});

	test("round-trips an id containing the key separator", () => {
		const documentFrequency = buildDocumentFrequency([["genre", "a\u0000b", 3]]);

		expect(documentFrequency.get("genre\u0000a\u0000b")).toBe(3);
	});

	test("reads a persisted key with a unicode id", () => {
		const builder = new RecommendationDocumentFrequencyBuilder();

		expect(builder.addKeyed("keyword\u0000keyword-øya🎬", 7)).toBeTrue();
		expect(builder.addKeyed("director\u0000someone", 7)).toBeFalse();

		const documentFrequency = builder.build();
		expect(documentFrequency.get("keyword\u0000keyword-øya🎬")).toBe(7);
		expect(documentFrequency.size).toBe(1);
	});
});

describe("recommendation document frequency persisted keys", () => {
	test("reads persisted keys with empty, separator-bearing and surrogate ids", () => {
		const builder = new RecommendationDocumentFrequencyBuilder();

		expect(builder.addKeyed("genre\u0000", 11)).toBeTrue();
		expect(builder.addKeyed("genre\u0000\u0000", 20)).toBeTrue();
		expect(builder.addKeyed("genre\u0000\u0000a", 21)).toBeTrue();
		expect(builder.addKeyed("genre\u0000a", 12)).toBeTrue();
		expect(builder.addKeyed("genre\u0000a\u0000", 22)).toBeTrue();
		expect(builder.addKeyed("genre\u0000a\u0000b", 13)).toBeTrue();
		expect(builder.addKeyed("genre\u0000ab", 14)).toBeTrue();
		expect(builder.addKeyed("genre\u0000a🎬b", 15)).toBeTrue();
		expect(builder.addKeyed("genre\u0000x\uD83Cy", 16)).toBeTrue();
		expect(builder.addKeyed("genre\u0000\uD83C", 17)).toBeTrue();
		expect(builder.addKeyed("genre\u0000🎬", 18)).toBeTrue();
		expect(builder.addKeyed("genre\u0000\uDFAC", 19)).toBeTrue();

		const documentFrequency = builder.build();
		expect([...documentFrequency]).toEqual([
			["genre\u0000", 11],
			["genre\u0000\u0000", 20],
			["genre\u0000\u0000a", 21],
			["genre\u0000a", 12],
			["genre\u0000a\u0000", 22],
			["genre\u0000a\u0000b", 13],
			["genre\u0000ab", 14],
			["genre\u0000a🎬b", 15],
			["genre\u0000x\uD83Cy", 16],
			["genre\u0000\uD83C", 17],
			["genre\u0000🎬", 18],
			["genre\u0000\uDFAC", 19],
		]);
	});
});
