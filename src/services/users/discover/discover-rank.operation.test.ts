import { afterEach, describe, expect, test } from "bun:test";

import { pluginOperationBus } from "@/system/extensions/plugin.operations";

import { rankRecommendations, rankTrending } from "./discover-rank.operation";

const PLUGIN_ID = "org.reelvault.rank-test";

const entries = [
	{ item: "first", metadataId: "md-1", score: 0.9 },
	{ item: "second", metadataId: "md-2", score: 0.6 },
	{ item: "third", metadataId: "md-3", score: 0.3 },
];

afterEach(() => pluginOperationBus.offPlugin(PLUGIN_ID));

describe("discovery ranking operations", () => {
	test("keeps the core order and scores when no handler is registered", async () => {
		const trending = await rankTrending(entries);
		const recommendations = await rankRecommendations(entries, "profile-1");

		expect(trending.map((entry) => [entry.item, entry.score])).toEqual([
			["first", 0.9],
			["second", 0.6],
			["third", 0.3],
		]);
		expect(recommendations.map((entry) => entry.item)).toEqual(["first", "second", "third"]);
	});

	test("before reorders and after rescales trending items", async () => {
		pluginOperationBus.register({
			pluginId: PLUGIN_ID,
			id: "trending.rank",
			phase: "before",
			handler: (input) => ({ ...input, items: input.items.toReversed() }),
		});
		pluginOperationBus.register({
			pluginId: PLUGIN_ID,
			id: "trending.rank",
			phase: "after",
			handler: (_input, output) => ({ items: output.items.map((item) => ({ ...item, score: item.score * 2 })) }),
		});

		const ranked = await rankTrending(entries);

		expect(ranked.map((entry) => entry.item)).toEqual(["third", "second", "first"]);
		expect(ranked.map((entry) => entry.score)).toEqual([0.6, 1.2, 1.8]);
	});

	test("recommendations.rank receives the profile id and applies the new order", async () => {
		let seenProfileId: string | undefined;
		pluginOperationBus.register({
			pluginId: PLUGIN_ID,
			id: "recommendations.rank",
			phase: "before",
			handler: (input) => {
				seenProfileId = input.profileId;

				return { ...input, items: input.items.toReversed() };
			},
		});

		const ranked = await rankRecommendations(entries, "profile-7");

		expect(seenProfileId).toBe("profile-7");
		expect(ranked.map((entry) => entry.item)).toEqual(["third", "second", "first"]);
	});

	test("drops injected ids and duplicate slots that the core did not produce", async () => {
		pluginOperationBus.register({
			pluginId: PLUGIN_ID,
			id: "trending.rank",
			phase: "after",
			handler: () => ({
				items: [
					{ metadataId: "ghost", score: 99 },
					{ metadataId: "md-1", score: 5 },
					{ metadataId: "md-1", score: 4 },
					{ metadataId: "md-2", score: 3 },
				],
			}),
		});

		const ranked = await rankTrending(entries);

		expect(ranked.map((entry) => entry.item)).toEqual(["first", "second"]);
		expect(ranked.map((entry) => entry.score)).toEqual([5, 3]);
	});

	test("an around handler can replace the ranked output", async () => {
		pluginOperationBus.register({
			pluginId: PLUGIN_ID,
			id: "recommendations.rank",
			phase: "around",
			handler: async (_input, next) => {
				const output = await next();

				return { items: output.items.toReversed() };
			},
		});

		const ranked = await rankRecommendations(entries, "profile-1");

		expect(ranked.map((entry) => entry.item)).toEqual(["third", "second", "first"]);
	});
});

describe("discovery ranking without a handler", () => {
	test("a repeated id keeps its first slot and score with the last item when no handler is registered", async () => {
		const repeated = [
			{ item: "first-a", metadataId: "md-1", score: 0.9 },
			{ item: "second", metadataId: "md-2", score: 0.6 },
			{ item: "first-b", metadataId: "md-1", score: 0.4 },
		];

		const trending = await rankTrending(repeated);
		const recommendations = await rankRecommendations(repeated, "profile-1");

		expect(trending).toEqual([
			{ item: "first-b", score: 0.9 },
			{ item: "second", score: 0.6 },
		]);
		expect(recommendations).toEqual([
			{ item: "first-b", score: 0.9 },
			{ item: "second", score: 0.6 },
		]);
	});

	test("an empty slate ranks to an empty list when no handler is registered", async () => {
		const trending = await rankTrending([]);
		const recommendations = await rankRecommendations([], "profile-1");

		expect(trending).toEqual([]);
		expect(recommendations).toEqual([]);
	});

	test("preserves each scored item with its extra fields when no handler is registered", async () => {
		const scored = [
			{ item: { id: "md-1", title: "First", year: 2001 }, metadataId: "md-1", score: 0.9 },
			{ item: { id: "md-2", title: "Second", year: 2002 }, metadataId: "md-2", score: 0.6 },
		];

		const ranked = await rankTrending(scored);

		expect(ranked).toEqual([
			{ item: { id: "md-1", title: "First", year: 2001 }, score: 0.9 },
			{ item: { id: "md-2", title: "Second", year: 2002 }, score: 0.6 },
		]);
	});
});

describe("discovery ranking handler fallbacks", () => {
	test("keeps the core order and scores with only the stripped fields visible to an identity handler", async () => {
		let seenItems: unknown;
		pluginOperationBus.register({
			pluginId: PLUGIN_ID,
			id: "trending.rank",
			phase: "before",
			handler: (input) => {
				seenItems = input.items;

				return input;
			},
		});

		const ranked = await rankTrending(entries);

		expect(seenItems).toEqual([
			{ metadataId: "md-1", score: 0.9 },
			{ metadataId: "md-2", score: 0.6 },
			{ metadataId: "md-3", score: 0.3 },
		]);
		expect(ranked.map((entry) => entry.item)).toEqual(["first", "second", "third"]);
		expect(ranked.map((entry) => entry.score)).toEqual([0.9, 0.6, 0.3]);
	});

	test("an after-only handler still rescales trending scores", async () => {
		pluginOperationBus.register({
			pluginId: PLUGIN_ID,
			id: "trending.rank",
			phase: "after",
			handler: (_input, output) => ({ items: output.items.map((item) => ({ ...item, score: item.score * 10 })) }),
		});

		const ranked = await rankTrending(entries);

		expect(ranked.map((entry) => entry.item)).toEqual(["first", "second", "third"]);
		expect(ranked.map((entry) => entry.score)).toEqual([9, 6, 3]);
	});

	test("a throwing trending handler is skipped and the core ranking stands", async () => {
		let handlerRan = false;
		pluginOperationBus.register({
			pluginId: PLUGIN_ID,
			id: "trending.rank",
			phase: "before",
			handler: () => {
				handlerRan = true;

				throw new Error("rank handler failure");
			},
		});

		const ranked = await rankTrending(entries);

		expect(handlerRan).toBe(true);
		expect(ranked).toEqual([
			{ item: "first", score: 0.9 },
			{ item: "second", score: 0.6 },
			{ item: "third", score: 0.3 },
		]);
	});
});
