import { describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { pluginMetadataService } from "./plugin.metadata";

const db = useTestDatabase();

/** Links a movie metadata row to one provider row, the way a provider match is stored. */
async function linkProvider(metadataId: string, name: string, externalId: string): Promise<void> {
	const client = db.client();
	const [provider] = await client
		.insert(schema.providers)
		.values({ stableKey: `${name}-${externalId}`, name, entityType: "movie", externalId })
		.returning({ id: schema.providers.id });
	if (!provider) throw new Error("Expected the provider insert to return a row");
	await client.insert(schema.metadataProviders).values({ metadataId, providerId: provider.id });
}

describe("pluginMetadataService.get", () => {
	test("maps nullable fields to undefined and providers to externalIds", async () => {
		const client = db.client();
		await insertMovieMediaFile(client, "/media/movie.mkv", "meta-1");
		await client.update(schema.metadata).set({ title: "Movie", overview: "Plot" }).where(eq(schema.metadata.id, "meta-1"));
		await linkProvider("meta-1", "tmdb", "42");
		await linkProvider("meta-1", "imdb", "tt0000042");

		const result = await pluginMetadataService.get("meta-1");

		expect(result).toMatchObject({
			id: "meta-1",
			type: "movie",
			title: "Movie",
			overview: "Plot",
			releaseDate: "2020-01-01",
		});
		expect(result?.originalTitle).toBeUndefined();
		expect(result?.tagline).toBeUndefined();
		expect(result?.status).toBeUndefined();
		expect(result?.externalIds).toHaveLength(2);
		expect(result?.externalIds).toEqual(
			expect.arrayContaining([
				{ providerId: "tmdb", entityType: "movie", externalId: "42" },
				{ providerId: "imdb", entityType: "movie", externalId: "tt0000042" },
			]),
		);
	});

	test("reads the content rating from its own column, separately from status", async () => {
		const client = db.client();
		await insertMovieMediaFile(client, "/media/movie.mkv", "meta-1");
		await client
			.update(schema.metadata)
			.set({ contentRating: "TV-MA", status: "Returning Series" })
			.where(eq(schema.metadata.id, "meta-1"));

		const result = await pluginMetadataService.get("meta-1");

		expect(result).toMatchObject({ contentRating: "TV-MA", status: "Returning Series" });
	});

	test("preserves empty provider strings instead of dropping them", async () => {
		const client = db.client();
		await insertMovieMediaFile(client, "/media/movie.mkv", "meta-1");
		await client.update(schema.metadata).set({ originalTitle: "", status: "" }).where(eq(schema.metadata.id, "meta-1"));

		const result = await pluginMetadataService.get("meta-1");

		expect(result).toMatchObject({ originalTitle: "", status: "" });
	});

	test("returns null for unknown metadata", async () => {
		await expect(pluginMetadataService.get("missing")).resolves.toBeNull();
	});
});

describe("pluginMetadataService.findManyByExternalIds", () => {
	test("maps availability rows with file counts", async () => {
		const client = db.client();
		await insertMovieMediaFile(client, "/media/movie.mkv", "meta-1");
		await client.update(schema.metadata).set({ title: "Movie" }).where(eq(schema.metadata.id, "meta-1"));
		await linkProvider("meta-1", "tmdb", "42");
		await client
			.insert(schema.metadata)
			.values({ id: "meta-2", stableKey: "meta-2", title: "Other", type: "movie", releaseDate: "2019-01-01" });
		await linkProvider("meta-2", "tmdb", "43");

		const rows = await pluginMetadataService.findManyByExternalIds("tmdb", ["42", "43"], "movie");

		expect(rows).toHaveLength(2);
		expect(rows).toEqual(
			expect.arrayContaining([
				{ externalId: "42", metadataId: "meta-1", title: "Movie", type: "movie", hasFiles: true, fileCount: 1 },
				{ externalId: "43", metadataId: "meta-2", title: "Other", type: "movie", hasFiles: false, fileCount: 0 },
			]),
		);
	});
});

/** Seeds `count` metadata rows with zero-padded ids bulk-000…, in id order. */
async function seedCatalogTitles(count: number): Promise<void> {
	await db
		.client()
		.insert(schema.metadata)
		.values(
			Array.from({ length: count }, (_, index) => {
				const id = `bulk-${String(index).padStart(3, "0")}`;

				return { id, stableKey: id, title: id, type: "movie" as const, releaseDate: "2020-01-01" };
			}),
		);
}

describe("pluginMetadataService.list", () => {
	test("pages titles in id order with their provider identities", async () => {
		const client = db.client();
		for (const id of ["meta-a", "meta-b", "meta-c"]) {
			await insertMovieMediaFile(client, `/media/${id}.mkv`, id);
			await client
				.update(schema.metadata)
				.set({ title: `Title ${id}` })
				.where(eq(schema.metadata.id, id));
		}
		await linkProvider("meta-b", "tmdb", "42");

		const page = await pluginMetadataService.list({ limit: 2, offset: 1 });

		expect(page.map((item) => item.id)).toEqual(["meta-b", "meta-c"]);
		expect(page[0]).toMatchObject({
			type: "movie",
			title: "Title meta-b",
			releaseDate: "2020-01-01",
			externalIds: [{ providerId: "tmdb", entityType: "movie", externalId: "42" }],
		});
		expect(page[1]?.externalIds).toEqual([]);
	});

	test("caps one call at 200 titles even when a plugin asks for the whole catalog", async () => {
		await seedCatalogTitles(205);

		const page = await pluginMetadataService.list({ limit: 10000 });

		expect(page).toHaveLength(200);
		expect(page[0]?.id).toBe("bulk-000");
		expect(page.at(-1)?.id).toBe("bulk-199");
	});

	test("returns the default page of fifty titles when called without paging options", async () => {
		await seedCatalogTitles(60);

		const page = await pluginMetadataService.list();

		expect(page).toHaveLength(50);
		expect(page[0]?.id).toBe("bulk-000");
		expect(page.at(-1)?.id).toBe("bulk-049");
	});

	test("treats a NaN limit as the default page instead of returning the whole catalog", async () => {
		await seedCatalogTitles(205);

		const page = await pluginMetadataService.list({ limit: Number.NaN });

		expect(page).toHaveLength(50);
		expect(page.at(-1)?.id).toBe("bulk-049");
	});

	test("returns one title for a limit of zero", async () => {
		await seedCatalogTitles(3);

		const page = await pluginMetadataService.list({ limit: 0 });

		expect(page.map((item) => item.id)).toEqual(["bulk-000"]);
	});

	test("starts at the first title for a negative offset", async () => {
		await seedCatalogTitles(3);

		const page = await pluginMetadataService.list({ limit: 2, offset: -10 });

		expect(page.map((item) => item.id)).toEqual(["bulk-000", "bulk-001"]);
	});
});

describe("pluginMetadataService.findByExternalId", () => {
	test("returns the availability of the matching external id", async () => {
		await insertMovieMediaFile(db.client(), "/media/movie.mkv", "meta-1");
		await linkProvider("meta-1", "tmdb", "42");

		await expect(pluginMetadataService.findByExternalId("tmdb", "42", "movie")).resolves.toMatchObject({
			metadataId: "meta-1",
			hasFiles: true,
		});
	});

	test("returns null when nothing matches", async () => {
		await expect(pluginMetadataService.findByExternalId("tmdb", "nope", "movie")).resolves.toBeNull();
	});
});
