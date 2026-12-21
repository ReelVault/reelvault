import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { MIB } from "@/utils/bytes/bytes.utils";
import { assertFound } from "@/utils/errors/domain.errors";

import { budgetsFromMemory } from "../../../../tests/helpers/budgets.helper";
import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { insertMetadata, insertMetadataCrew, insertPeople } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import {
	clearSimilarIdsCache,
	createSimilarIdsCache,
	findSimilarSource,
	similarIdsCacheBudgets,
	weighSimilarIds,
} from "./metadata-recommendations.reader";
import { metadataRepository } from "./metadata.repository";

const db = useTestDatabase();

beforeEach(() => clearSimilarIdsCache());
afterEach(() => clearSimilarIdsCache());

async function seedSharedGenre(): Promise<void> {
	const client = db.client();
	await insertMovieMediaFile(client, "/media/a.mkv", "meta-a");
	await insertMovieMediaFile(client, "/media/b.mkv", "meta-b");
	await insertMovieMediaFile(client, "/media/c.mkv", "meta-c");
	await client.insert(schema.genres).values({ id: "g-action", stableKey: "g-action", name: "Action" });
	await client.insert(schema.metadataGenres).values([
		{ metadataId: "meta-a", genreId: "g-action" },
		{ metadataId: "meta-b", genreId: "g-action" },
	]);
}

function idsOf(page: { data: Array<{ id: string }> }): string[] {
	return page.data.map((item) => item.id);
}

describe("similar titles cache", () => {
	test("ranks by shared traits and serves the same ranked ids from the cache", async () => {
		await seedSharedGenre();

		const first = await metadataRepository.findSimilarPage("meta-a", { limit: 2 });
		const second = await metadataRepository.findSimilarPage("meta-a", { limit: 2 });

		expect(idsOf(first)).toEqual(["meta-b"]);
		expect(idsOf(second)).toEqual(["meta-b"]);
	});

	test("serves a repeat read from the ranked window when the caller pre-fetches the source", async () => {
		await seedSharedGenre();
		const source = metadataRepository.findSimilarSource("meta-a");
		expect(idsOf(await metadataRepository.findSimilarPage("meta-a", { limit: 2 }, source))).toEqual(["meta-b"]);

		await db.client().insert(schema.metadataGenres).values({ metadataId: "meta-c", genreId: "g-action" });
		const refetched = metadataRepository.findSimilarSource("meta-a");
		expect(idsOf(await metadataRepository.findSimilarPage("meta-a", { limit: 2 }, refetched))).toEqual(["meta-b"]);
	});

	test("serves the compat card source from the window a catalog read filled", async () => {
		await seedSharedGenre();
		const source = metadataRepository.findSimilarSource("meta-a");
		expect(idsOf(await metadataRepository.findSimilarPage("meta-a", { limit: 2 }, source))).toEqual(["meta-b"]);

		await db.client().insert(schema.metadataGenres).values({ metadataId: "meta-c", genreId: "g-action" });
		const card = await metadataRepository.findByIdForRead("meta-a");
		assertFound(card, "Metadata", "meta-a");
		expect(idsOf(await metadataRepository.findSimilarPage("meta-a", { limit: 2 }, card))).toEqual(["meta-b"]);
	});

	test("a page past the similar window answers exactly its limit of ids", async () => {
		// Offset + limit above the ranked window (512) takes the direct read; the
		// repository fetches one lookahead row per read to know a next page exists.
		const rows = Array.from({ length: 515 }, (_, index) => ({
			id: `meta-w-${String(index).padStart(3, "0")}`,
			stableKey: `meta-w-${index}`,
			title: `Window ${index}`,
			type: "movie" as const,
			releaseDate: "2020-01-01",
		}));
		await insertMetadata(db.client(), [
			...rows,
			{ id: "meta-source", stableKey: "meta-source", title: "Source", type: "movie", releaseDate: "2020-01-01" },
		]);

		const page = await metadataRepository.findSimilarPage("meta-source", { limit: 257, page: 2 });

		// The fallback ranking orders by id DESC; offset 257 of 515 leaves ids 257..1.
		const expectedIds = Array.from({ length: 257 }, (_, index) => `meta-w-${String(257 - index).padStart(3, "0")}`);
		expect(page.data.map((row) => row.id)).toEqual(expectedIds);
		expect(page.total).toBe(515);
	});

	test("a projection change does not change the cached ranking", async () => {
		await seedSharedGenre();
		const full = await metadataRepository.findSimilarPage("meta-a", { limit: 2 });

		const projected = await metadataRepository.findSimilarPage("meta-a", { limit: 2, fields: "id,title" });

		expect(idsOf(projected)).toEqual(idsOf(full));
		expect(projected.data[0]?.title).toBe("meta-b");
	});

	test("the source read drops unweighted crew and pins the shared-trait order", async () => {
		await seedSharedGenre();
		// The job has to fall under the credit floor, which compares the titles that
		// carry it with every crewed title of the type: 2 of 9 is unweighted, 2 of 2 is not.
		await insertPeople(db.client(), { id: "p-2", name: "Editor", stableKey: "p-2" });
		for (let index = 0; index < 7; index++) {
			await insertMovieMediaFile(db.client(), `/media/filler-${index}.mkv`, `meta-filler-${index}`);
			await insertMetadataCrew(db.client(), [
				{ metadataId: `meta-filler-${index}`, personId: "p-2", job: "Editor", department: "Editing" },
			]);
		}
		await insertPeople(db.client(), { id: "p-1", name: "Director", stableKey: "p-1" });
		await insertMetadataCrew(db.client(), [
			{ metadataId: "meta-a", personId: "p-1", job: "job-without-census-weight", department: "Camera" },
			{ metadataId: "meta-b", personId: "p-1", job: "job-without-census-weight", department: "Camera" },
		]);

		const source = findSimilarSource("meta-a");
		expect(source?.crew).toEqual([]);
		expect(source?.genres).toEqual([{ id: "g-action" }]);
		expect(findSimilarSource("meta-missing")).toBeUndefined();
		expect(idsOf(await metadataRepository.findSimilarPage("meta-a", { limit: 2 }))).toEqual(["meta-b"]);
	});

	test("a catalog write refreshes the ranking only after the cache is invalidated", async () => {
		await seedSharedGenre();
		expect(idsOf(await metadataRepository.findSimilarPage("meta-a", { limit: 2 }))).toEqual(["meta-b"]);

		await db.client().insert(schema.metadataGenres).values({ metadataId: "meta-c", genreId: "g-action" });
		expect(idsOf(await metadataRepository.findSimilarPage("meta-a", { limit: 2 }))).toEqual(["meta-b"]);

		clearSimilarIdsCache();
		expect(idsOf(await metadataRepository.findSimilarPage("meta-a", { limit: 2 }))).toEqual(["meta-c", "meta-b"]);
	});
});

describe("similar ids cache budget", () => {
	test("charges one id slot per ranked id", () => {
		expect(weighSimilarIds({ ids: ["meta-a", "meta-b"], total: 2 })).toBe(256 + 2 * 96);
		expect(weighSimilarIds({ ids: [], total: 0 })).toBe(256);
	});

	test("evicts the oldest ranked page once its byte budget is spent and keeps the newest one", () => {
		const cache = createSimilarIdsCache({ maxWeight: 1000, maxSize: -1 });
		const second = { ids: ["meta-b", "meta-c"], total: 2 };
		cache.set("first", { ids: Array.from({ length: 10 }, (_, index) => `meta-${index}`), total: 10 });
		cache.set("second", second);

		expect(cache.get("first")).toBeNull();
		expect(cache.get("second")).toEqual(second);
		cache.destroy();
	});

	test("sizes the byte budget from installed RAM", () => {
		expect(budgetsFromMemory(similarIdsCacheBudgets, [1, 2, 8, 32])).toEqual([
			{ maxWeight: 2 * MIB, maxSize: 256 },
			{ maxWeight: 4 * MIB, maxSize: 512 },
			{ maxWeight: 16 * MIB, maxSize: 1024 },
			{ maxWeight: 32 * MIB, maxSize: 2048 },
		]);
	});
});
