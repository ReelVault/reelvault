import { describe, expect, test } from "bun:test";

import {
	type RecommendationKeywordConcentration,
	RecommendationKeywordConcentrationBuilder,
} from "./recommendation-keyword-concentration.utils";

function buildConcentration(entries: ReadonlyArray<readonly [string, number]>): RecommendationKeywordConcentration {
	const builder = new RecommendationKeywordConcentrationBuilder();
	for (const [keywordId, concentration] of entries) builder.add(keywordId, concentration);

	return builder.build();
}

describe("recommendation keyword concentration", () => {
	test("returns the concentration of a unicode keyword id", () => {
		const concentration = buildConcentration([["keyword-日本語🎬", 0.25]]);

		expect(concentration.get("keyword\u0000keyword-日本語🎬")).toBe(0.25);
		expect(concentration.size).toBe(1);
	});

	test("keeps a zero concentration instead of dropping the keyword", () => {
		const concentration = buildConcentration([["keyword-spread", 0]]);

		expect(concentration.get("keyword\u0000keyword-spread")).toBe(0);
		expect(concentration.has("keyword\u0000keyword-spread")).toBeTrue();
		expect(concentration.size).toBe(1);
	});

	test("keeps the last concentration when a keyword is added twice", () => {
		const concentration = buildConcentration([
			["keyword-noir", 0.2],
			["keyword-noir", 0.7],
		]);

		expect(concentration.get("keyword\u0000keyword-noir")).toBe(0.7);
		expect(concentration.size).toBe(1);
	});

	test("keeps the first position when a duplicate arrives out of order", () => {
		const concentration = buildConcentration([
			["keyword-b", 0.2],
			["keyword-a", 0.9],
			["keyword-b", 0.7],
		]);

		expect([...concentration]).toEqual([
			["keyword\u0000keyword-b", 0.7],
			["keyword\u0000keyword-a", 0.9],
		]);
		expect(concentration.size).toBe(2);
	});

	test("reads back keywords added out of order in insertion order", () => {
		const concentration = buildConcentration([
			["keyword-zebra", 0.25],
			["keyword-alpha", 1],
			["keyword-mid", 0.3333333333333333],
		]);

		expect(concentration.get("keyword\u0000keyword-zebra")).toBe(0.25);
		expect(concentration.get("keyword\u0000keyword-alpha")).toBe(1);
		expect(concentration.get("keyword\u0000keyword-mid")).toBe(0.3333333333333333);
		expect([...concentration]).toEqual([
			["keyword\u0000keyword-zebra", 0.25],
			["keyword\u0000keyword-alpha", 1],
			["keyword\u0000keyword-mid", 0.3333333333333333],
		]);
	});

	test("misses absent, unprefixed and non-keyword keys", () => {
		const concentration = buildConcentration([["keyword-alpha", 0.5]]);

		expect(concentration.get("keyword\u0000keyword-absent")).toBeUndefined();
		expect(concentration.get("keyword-alpha")).toBeUndefined();
		expect(concentration.get("genre\u0000keyword-alpha")).toBeUndefined();
		expect(concentration.has("keyword\u0000keyword-absent")).toBeFalse();
		expect(concentration.has("genre\u0000keyword-alpha")).toBeFalse();
	});

	test("holds no keywords when none were added", () => {
		const concentration = buildConcentration([]);

		expect(concentration.size).toBe(0);
		expect(concentration.get("keyword\u0000keyword-alpha")).toBeUndefined();
		expect([...concentration]).toEqual([]);
	});

	test("reads a persisted key with a unicode id", () => {
		const builder = new RecommendationKeywordConcentrationBuilder();

		expect(builder.addKeyed("keyword\u0000keyword-øya🎬", 0.75)).toBeTrue();
		expect(builder.addKeyed("genre\u0000keyword-øya🎬", 0.75)).toBeFalse();
		expect(builder.addKeyed("keyword-øya🎬", 0.75)).toBeFalse();

		const concentration = builder.build();
		expect(concentration.get("keyword\u0000keyword-øya🎬")).toBe(0.75);
		expect(concentration.size).toBe(1);
	});

	test("round-trips an id containing the key separator", () => {
		const concentration = buildConcentration([["a\u0000b", 0.125]]);

		expect(concentration.get("keyword\u0000a\u0000b")).toBe(0.125);
	});
});

describe("recommendation keyword concentration duplicate order", () => {
	test("keeps first-add order and last values when duplicates leave position gaps", () => {
		const concentration = buildConcentration([
			["keyword-mid", 0.1],
			["keyword-alpha", 0.2],
			["keyword-mid", 0.3],
			["keyword-zeta", 0.4],
			["keyword-alpha", 0.5],
			["keyword-beta", 0.6],
		]);

		expect([...concentration]).toEqual([
			["keyword\u0000keyword-mid", 0.3],
			["keyword\u0000keyword-alpha", 0.5],
			["keyword\u0000keyword-zeta", 0.4],
			["keyword\u0000keyword-beta", 0.6],
		]);
		expect(concentration.get("keyword\u0000keyword-mid")).toBe(0.3);
		expect(concentration.get("keyword\u0000keyword-alpha")).toBe(0.5);
		expect(concentration.get("keyword\u0000keyword-zeta")).toBe(0.4);
		expect(concentration.get("keyword\u0000keyword-beta")).toBe(0.6);
		expect(concentration.size).toBe(4);
	});

	test("keeps the first position of a keyword duplicated after later keywords arrive", () => {
		const concentration = buildConcentration([
			["keyword-delta", 0.11],
			["keyword-charlie", 0.22],
			["keyword-bravo", 0.33],
			["keyword-alpha", 0.44],
			["keyword-delta", 0.55],
		]);

		expect([...concentration]).toEqual([
			["keyword\u0000keyword-delta", 0.55],
			["keyword\u0000keyword-charlie", 0.22],
			["keyword\u0000keyword-bravo", 0.33],
			["keyword\u0000keyword-alpha", 0.44],
		]);
		expect(concentration.get("keyword\u0000keyword-delta")).toBe(0.55);
		expect(concentration.size).toBe(4);
	});
});

describe("recommendation keyword concentration persisted keys", () => {
	test("reads persisted keys with empty, separator-bearing and surrogate ids", () => {
		const builder = new RecommendationKeywordConcentrationBuilder();

		expect(builder.addKeyed("keyword\u0000", 0.11)).toBeTrue();
		expect(builder.addKeyed("keyword\u0000a", 0.12)).toBeTrue();
		expect(builder.addKeyed("keyword\u0000ab", 0.13)).toBeTrue();
		expect(builder.addKeyed("keyword\u0000a\u0000b", 0.14)).toBeTrue();
		expect(builder.addKeyed("keyword\u0000🎬", 0.15)).toBeTrue();
		expect(builder.addKeyed("keyword\u0000x\uD83Cy", 0.16)).toBeTrue();
		expect(builder.addKeyed("keyword\u0000\uD83C", 0.17)).toBeTrue();
		expect(builder.addKeyed("keyword\u0000\uDFAC", 0.18)).toBeTrue();
		expect(builder.addKeyed("keyword\u0000\u0000a", 0.22)).toBeTrue();
		expect(builder.addKeyed("keyword\u0000a\u0000", 0.23)).toBeTrue();
		expect(builder.addKeyed("keyword\u0000🎬", 0.99)).toBeTrue();

		const concentration = builder.build();
		expect([...concentration]).toEqual([
			["keyword\u0000", 0.11],
			["keyword\u0000a", 0.12],
			["keyword\u0000ab", 0.13],
			["keyword\u0000a\u0000b", 0.14],
			["keyword\u0000🎬", 0.99],
			["keyword\u0000x\uD83Cy", 0.16],
			["keyword\u0000\uD83C", 0.17],
			["keyword\u0000\uDFAC", 0.18],
			["keyword\u0000\u0000a", 0.22],
			["keyword\u0000a\u0000", 0.23],
		]);
	});
});
