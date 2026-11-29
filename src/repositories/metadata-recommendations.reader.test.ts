import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { insertMovieMediaFile } from "../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../tests/helpers/test-database.helper";
import { metadataRepository } from "./metadata.repository";
import { clearSimilarIdsCache } from "./metadata-recommendations.reader";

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
