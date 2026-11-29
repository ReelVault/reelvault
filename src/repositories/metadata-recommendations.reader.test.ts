import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SystemResourcesService } from "@/config/system-resources.service";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { MIB } from "@/utils/bytes.utils";
import { insertMovieMediaFile } from "../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../tests/helpers/test-database.helper";
import { metadataRepository } from "./metadata.repository";
import { clearSimilarIdsCache, createSimilarIdsCache, similarIdsCacheBudgets, weighSimilarIds } from "./metadata-recommendations.reader";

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

	test("a projection change does not change the cached ranking", async () => {
		await seedSharedGenre();
		const full = await metadataRepository.findSimilarPage("meta-a", { limit: 2 });

		const projected = await metadataRepository.findSimilarPage("meta-a", { limit: 2, fields: "id,title" });

		expect(idsOf(projected)).toEqual(idsOf(full));
		expect(projected.data[0]?.title).toBe("meta-b");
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
		const budgets = (gib: number) => similarIdsCacheBudgets(new SystemResourcesService({ totalMemoryKiB: () => gib * MIB }));

		expect(budgets(2)).toEqual({ maxWeight: 4 * MIB, maxSize: 512 });
		expect(budgets(8)).toEqual({ maxWeight: 16 * MIB, maxSize: 1024 });
		expect(budgets(32)).toEqual({ maxWeight: 32 * MIB, maxSize: 2048 });
	});
});
