import { describe, expect, test } from "bun:test";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import type { LocalMetadataCard } from "@/repositories/catalog/metadata-relations/relations.types";
import { toMap } from "@/utils/array/array.utils";
import { insertMetadata } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { scoreTrending } from "./recommendation-trending.service";

const db = useTestDatabase();

/** The pre-bounded-selection algorithm: score every candidate, stable-sort descending, slice. */
function sortAndSliceTrending(
	activityRows: Array<{ metadataId: string | null; playCount: number }>,
	recentlyAdded: LocalMetadataCard[],
	limit: number,
	knownMap: Map<string, LocalMetadataCard>,
): string[] {
	const validActivity = activityRows.filter((row): row is { metadataId: string; playCount: number } => Boolean(row.metadataId));

	if (validActivity.length === 0) {
		return recentlyAdded
			.toSorted((a, b) => b.popularity - a.popularity)
			.slice(0, limit)
			.map((item) => item.id);
	}

	let maxPlayCount = 0;
	let maxPopularity = 0;
	for (const row of validActivity) {
		if (row.playCount > maxPlayCount) maxPlayCount = row.playCount;

		const popularity = knownMap.get(row.metadataId)?.popularity ?? 0;
		if (popularity > maxPopularity) maxPopularity = popularity;
	}

	const playById = new Map<string, number>();
	for (const row of validActivity) playById.set(row.metadataId, row.playCount);

	const scored: Array<{ id: string; score: number }> = [];
	for (const row of validActivity) {
		const item = knownMap.get(row.metadataId);
		if (!item) continue;

		const normalizedPlay = maxPlayCount > 0 ? (playById.get(row.metadataId) ?? 0) / maxPlayCount : 0;
		const normalizedPopularity = maxPopularity > 0 ? item.popularity / maxPopularity : 0;
		scored.push({ id: item.id, score: normalizedPlay * 0.6 + normalizedPopularity * 0.4 });
	}

	scored.sort((left, right) => right.score - left.score);

	return scored.slice(0, limit).map((entry) => entry.id);
}

async function insertCorpus(prefix: string) {
	const ids = Array.from({ length: 240 }, (_, index) => `${prefix}-${String(index).padStart(3, "0")}`);
	await insertMetadata(
		db.client(),
		ids.map((id, index) => ({
			id,
			stableKey: id,
			title: id,
			type: "movie" as const,
			releaseDate: "2020-01-01",
			popularity: (index * 37) % 50,
		})),
	);
	const corpus = await metadataRepository.findManyByIdsWithRelations(ids);

	return { ids, corpus, known: toMap(corpus, (item) => item.id) };
}

describe("scoreTrending", () => {
	test("breaks an equal play count by popularity", async () => {
		await insertMetadata(db.client(), [
			{ id: "aaa-niche", stableKey: "aaa-niche", title: "aaa-niche", type: "movie", releaseDate: "2020-01-01", popularity: 40 },
			{ id: "zzz-fan", stableKey: "zzz-fan", title: "zzz-fan", type: "movie", releaseDate: "2020-01-01", popularity: 90 },
		]);
		// Popularity is normalised by the largest value in knownMap, so the items are loaded before the call.
		const known = toMap(await metadataRepository.findManyByIdsWithRelations(["aaa-niche", "zzz-fan"]), (item) => item.id);

		// The niche title comes first in the activity rows, so only the popularity term can move the fan title ahead.
		const trending = scoreTrending(
			[
				{ metadataId: "aaa-niche", playCount: 1 },
				{ metadataId: "zzz-fan", playCount: 1 },
			],
			[],
			10,
			known,
		);

		expect(trending.map((entry) => entry.item.id)).toEqual(["zzz-fan", "aaa-niche"]);
	});

	test("ranks a hydrated title by the same popularity scale as the titles it was given", async () => {
		await insertMetadata(db.client(), [
			{ id: "watched-a-lot", stableKey: "watched-a-lot", title: "watched-a-lot", type: "movie", releaseDate: "2020-01-01", popularity: 10 },
			{
				id: "barely-watched",
				stableKey: "barely-watched",
				title: "barely-watched",
				type: "movie",
				releaseDate: "2020-01-01",
				popularity: 100,
			},
		]);
		// Discover hydrates every trending id in its one catalog batch, so both titles arrive in knownMap.
		const known = toMap(await metadataRepository.findManyByIdsWithRelations(["watched-a-lot", "barely-watched"]), (item) => item.id);

		// 100 plays and popularity 10 score 0.64; 1 play and popularity 100 score 0.406.
		const trending = scoreTrending(
			[
				{ metadataId: "watched-a-lot", playCount: 100 },
				{ metadataId: "barely-watched", playCount: 1 },
			],
			[],
			10,
			known,
		);

		expect(trending.map((entry) => entry.item.id)).toEqual(["watched-a-lot", "barely-watched"]);
	});

	test("returns the sort-and-slice order at every limit on a corpus with tied scores", async () => {
		const { ids, known } = await insertCorpus("corp");
		const activityRows: Array<{ metadataId: string | null; playCount: number }> = ids.map((id, index) => ({
			metadataId: id,
			playCount: (index * 53) % 20,
		}));
		// A repeated id (last play count wins), an id never loaded into knownMap, and a null id.
		activityRows.push(
			{ metadataId: "corp-003", playCount: 7 },
			{ metadataId: "corp-missing", playCount: 99 },
			{ metadataId: null, playCount: 5 },
		);

		for (const limit of [0, 1, 7, 24, 50, 240, 500]) {
			const actual = scoreTrending(activityRows, [], limit, known).map((entry) => entry.item.id);

			expect(actual).toEqual(sortAndSliceTrending(activityRows, [], limit, known));
		}
	});

	test("returns the sort-and-slice order at every limit on the popularity fallback corpus", async () => {
		const { corpus, known } = await insertCorpus("corf");

		for (const limit of [0, 1, 7, 24, 50, 240, 500]) {
			const actual = scoreTrending([], corpus, limit, known).map((entry) => entry.item.id);

			expect(actual).toEqual(sortAndSliceTrending([], corpus, limit, known));
		}
	});

	test("keeps the earlier title when popularity ties at the fallback cut", async () => {
		await insertMetadata(db.client(), [
			{ id: "fb-x", stableKey: "fb-x", title: "fb-x", type: "movie", releaseDate: "2020-01-01", popularity: 5 },
			{ id: "fb-y", stableKey: "fb-y", title: "fb-y", type: "movie", releaseDate: "2020-01-01", popularity: 9 },
			{ id: "fb-z", stableKey: "fb-z", title: "fb-z", type: "movie", releaseDate: "2020-01-01", popularity: 9 },
			{ id: "fb-w", stableKey: "fb-w", title: "fb-w", type: "movie", releaseDate: "2020-01-01", popularity: 1 },
		]);
		const recentlyAdded = await metadataRepository.findManyByIdsWithRelations(["fb-x", "fb-y", "fb-z", "fb-w"]);
		// findManyByIds order is not the input order, so pin the pool order the fallback sees.
		const pool = ["fb-x", "fb-y", "fb-z", "fb-w"].flatMap((id) => recentlyAdded.filter((item) => item.id === id));

		const trending = scoreTrending([], pool, 2, new Map());

		expect(trending.map((entry) => entry.item.id)).toEqual(["fb-y", "fb-z"]);
	});
});
