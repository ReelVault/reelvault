import { afterEach, describe, expect, test } from "bun:test";

import { pickBestMatch } from "@/utils/media/media-match/ranking.utils";
import { scoreCandidate } from "@/utils/media/media-match/score.matcher";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { type SearchCandidate, searchWithVariants } from "./query-variants.service";

const LONG_TITLE = "Obscure Movie: A Long Subtitle";
const SIX_VARIANT_TITLE = "The Matrix: Reloaded Directors Cut & Extended (2003) -";
// Captured before the module mock below; the import binding is live and would recurse.
const realScoreCandidate = scoreCandidate;
let scoreCalls = 0;

function candidate(externalId: string, title: string, releaseDate?: string, popularity?: number, voteCount?: number): SearchCandidate {
	return { externalId, title, releaseDate, popularity, voteCount };
}

/** The previous algorithm: re-score every merged candidate after each variant. */
function oldSearchWithVariants(batches: ReadonlyArray<readonly SearchCandidate[]>, title: string, year: number) {
	const merged = new Map<string, SearchCandidate>();
	let bestId: string | undefined;
	let acceptedVariant: number | undefined;
	const before = scoreCalls;
	let queried = 0;
	for (const batch of batches) {
		queried++;
		for (const result of batch) {
			if (!merged.has(result.externalId)) merged.set(result.externalId, result);
		}

		const best = pickBestMatch([...merged.values()], title, year, 0.45);
		if (best) {
			bestId = best.item.externalId;
			if (best.score >= 0.88) {
				acceptedVariant = queried;
				break;
			}
		}
	}

	return {
		acceptedVariant,
		bestId,
		queriedVariants: queried,
		order: [...merged.keys()],
		scoreCalls: scoreCalls - before,
	};
}

afterEach(() => {
	restoreModuleMocks();
	scoreCalls = 0;
});

describe("searchWithVariants", () => {
	test("keeps the first occurrence of a result that a later variant returns again", async () => {
		const queries: string[] = [];
		const result = await searchWithVariants(
			(query) => {
				queries.push(query);
				// The first phrasing finds a non-matching title; a later one returns the same id again, plus a new one.
				return Promise.resolve(
					queries.length === 1
						? [{ externalId: "id-1", title: "Unrelated Film" }]
						: [
								{ externalId: "id-1", title: LONG_TITLE },
								{ externalId: "id-2", title: "Obscure Movie II" },
							],
				);
			},
			LONG_TITLE,
			undefined,
		);

		// LONG_TITLE has two phrasings: the title itself and its punctuation-free form.
		expect(queries).toHaveLength(2);
		expect(result).toEqual([
			{ externalId: "id-1", title: "Unrelated Film" },
			{ externalId: "id-2", title: "Obscure Movie II" },
		]);
	});

	test("stops querying variants once a confident match is found", async () => {
		const queries: string[] = [];
		await searchWithVariants(
			(query) => {
				queries.push(query);

				return Promise.resolve([
					{ externalId: "id-1", title: LONG_TITLE, originalTitle: LONG_TITLE, releaseDate: "2001-01-01", popularity: 10, voteCount: 100 },
				]);
			},
			LONG_TITLE,
			2001,
		);

		// An exact title and year reach the stop score, so only the first of the several phrasings is queried.
		expect(queries).toEqual([LONG_TITLE]);
	});

	test("continues to the next variant when the first yields nothing", async () => {
		let calls = 0;
		const result = await searchWithVariants(
			() => {
				calls++;

				return Promise.resolve(calls === 1 ? [] : [{ externalId: "late-1", title: LONG_TITLE }]);
			},
			LONG_TITLE,
			undefined,
		);

		expect(calls).toBe(2);
		expect(result).toEqual([{ externalId: "late-1", title: LONG_TITLE }]);
	});

	test("keeps querying variants after an acceptable but non-confident match", async () => {
		const queries: string[] = [];
		const result = await searchWithVariants(
			(query) => {
				queries.push(query);

				// The first phrasing matches the title but not the year, so the match
				// is trusted yet below the score that stops the variant walk.
				return Promise.resolve(
					queries.length === 1
						? [{ externalId: "weak", title: LONG_TITLE, releaseDate: "1990-01-01" }]
						: [{ externalId: "strong", title: LONG_TITLE, releaseDate: "2020-01-01" }],
				);
			},
			LONG_TITLE,
			2020,
		);

		expect(queries).toHaveLength(2);
		expect(result.map((item) => item.externalId)).toEqual(["weak", "strong"]);
	});
});

describe("searchWithVariants score reuse", () => {
	test("scores each unique candidate once across six variants and keeps the full re-score decision", async () => {
		mockModuleWithRealExports("@/utils/media/media-match/score.matcher", {
			scoreCandidate: (...args: Parameters<typeof realScoreCandidate>) => {
				scoreCalls++;

				return realScoreCandidate(...args);
			},
		});

		const batches = [
			[candidate("first", "Unrelated Film One"), candidate("second", "Unrelated Film Two")],
			[candidate("second", "Unrelated Film Two"), candidate("third", "The Matrix Reloaded", "2003-05-15")],
			[candidate("fourth", "A Different Movie", "1999-01-01")],
			[candidate("third", "The Matrix Reloaded", "2003-05-15"), candidate("fifth", "Another Movie")],
			[candidate("sixth", "Irrelevant Title", "2010-01-01")],
			[candidate("hit", SIX_VARIANT_TITLE, "2003-01-01", 100, 10000)],
		];

		const old = oldSearchWithVariants(batches, SIX_VARIANT_TITLE, 2003);
		expect(old.acceptedVariant).toBe(6);
		expect(old.bestId).toBe("hit");
		expect(old.scoreCalls).toBe(27);

		scoreCalls = 0;
		let queriedVariants = 0;
		const result = await searchWithVariants(
			() => {
				const batch = batches[queriedVariants] ?? [];
				queriedVariants++;

				return Promise.resolve(batch);
			},
			SIX_VARIANT_TITLE,
			2003,
		);

		expect(queriedVariants).toBe(old.queriedVariants);
		expect(result.map((item) => item.externalId)).toEqual(old.order);
		expect(scoreCalls).toBe(7);
	});
});
