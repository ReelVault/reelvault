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
