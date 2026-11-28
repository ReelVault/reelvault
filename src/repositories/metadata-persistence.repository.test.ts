import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { insertEpisodes, insertMetadata } from "../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../tests/helpers/test-database.helper";
import { metadataPersistenceRepository } from "./metadata-persistence.repository";

const db = useTestDatabase();

async function insertMovie(): Promise<string> {
	const [row] = await db
		.client()
		.insert(schema.metadata)
		.values({
			stableKey: `rematch-test-${crypto.randomUUID()}`,
			title: "Kept title",
			type: "movie",
			releaseDate: "2001-01-01",
			overview: "Old overview",
		})
		.returning({ id: schema.metadata.id });
	if (!row) throw new Error("metadata insert returned no row");

	return row.id;
}

async function storedRatingValue(metadataId: string): Promise<number | null> {
	const [row] = await db
		.client()
		.select({ value: schema.metadata.ratingValue })
		.from(schema.metadata)
		.where(eq(schema.metadata.id, metadataId));

	return row?.value ?? null;
}

test("a provider relink stores the most-voted rating as the title's summary", async () => {
	const metadataId = await insertMovie();

	await metadataPersistenceRepository.syncMetadataRelations(metadataId, "tmdb", {
		externalId: "603",
		title: "Kept title",
		releaseDate: "2001-01-01",
		ratings: [
			{ source: "imdb", value: 8, maxValue: 10, votes: 100 },
			{ source: "metacritic", value: 47, maxValue: 100, votes: 200 },
		],
	});

	expect(await storedRatingValue(metadataId)).toBe(4.7);
});

test("replacing ratings with an empty payload clears the title's summary", async () => {
	const metadataId = await insertMovie();
	const metadata = {
		externalId: "603",
		title: "Kept title",
		releaseDate: "2001-01-01",
		ratings: [{ source: "imdb", value: 8, maxValue: 10, votes: 100 }],
	};
	await metadataPersistenceRepository.syncMetadataRelations(metadataId, "tmdb", metadata);
	expect(await storedRatingValue(metadataId)).toBe(8);

	await metadataPersistenceRepository.syncMetadataRelations(metadataId, "tmdb", { ...metadata, ratings: [] });

	expect(await storedRatingValue(metadataId)).toBeNull();
});

test("locked ratings keep their stored summary when another provider is linked", async () => {
	const metadataId = await insertMovie();
	await metadataPersistenceRepository.syncMetadataRelations(metadataId, "tmdb", {
		externalId: "603",
		title: "Kept title",
		releaseDate: "2001-01-01",
		ratings: [{ source: "imdb", value: 8, maxValue: 10, votes: 100 }],
	});

	await metadataPersistenceRepository.syncMetadataRelations(
		metadataId,
		"imdb",
		{
			externalId: "tt0266543",
			title: "Kept title",
			releaseDate: "2001-01-01",
			ratings: [{ source: "metacritic", value: 47, maxValue: 100, votes: 200 }],
		},
		["ratings"],
	);

	expect(await storedRatingValue(metadataId)).toBe(8);
});

test("a rematch stores the incoming rating summary", async () => {
	const metadataId = await insertMovie();

	await metadataPersistenceRepository.rematchProviderMetadata({
		metadataId,
		type: "movie",
		providerName: "tmdb",
		metadata: {
			externalId: "603",
			title: "Replaced title",
			releaseDate: "1999-03-31",
			ratings: [{ source: "tmdb", value: 7.5, maxValue: 10, votes: 10 }],
		},
	});

	expect(await storedRatingValue(metadataId)).toBe(7.5);
});

test("a rematch keeps a locked field and updates the unlocked ones", async () => {
	const metadataId = await insertMovie();

	await metadataPersistenceRepository.rematchProviderMetadata({
		metadataId,
		type: "movie",
		providerName: "tmdb",
		metadata: { externalId: "603", title: "Replaced title", releaseDate: "1999-03-31", overview: "New overview" },
		lockedFields: ["title"],
	});

	const [stored] = await db
		.client()
		.select({
			title: schema.metadata.title,
			overview: schema.metadata.overview,
			releaseDate: schema.metadata.releaseDate,
			primaryProviderId: schema.metadata.primaryProviderId,
		})
		.from(schema.metadata)
		.where(eq(schema.metadata.id, metadataId));

	expect(stored).toEqual({
		title: "Kept title",
		overview: "New overview",
		releaseDate: "1999-03-31",
		primaryProviderId: "tmdb",
	});
});

test("without locks a rematch overwrites the title", async () => {
	const metadataId = await insertMovie();

	await metadataPersistenceRepository.rematchProviderMetadata({
		metadataId,
		type: "movie",
		providerName: "tmdb",
		metadata: { externalId: "603", title: "Replaced title", releaseDate: "1999-03-31", overview: "New overview" },
	});

	const [stored] = await db
		.client()
		.select({ title: schema.metadata.title })
		.from(schema.metadata)
		.where(eq(schema.metadata.id, metadataId));

	expect(stored).toEqual({ title: "Replaced title" });
});

test("a regular episode that shares a number with a special is reported as newly created", async () => {
	const [show] = await insertMetadata(db.client(), [
		{ stableKey: "show:special-clash", title: "Show", type: "tv_show", releaseDate: "2001-01-01" },
	]);
	if (!show) throw new Error("metadata insert returned no row");
	const seasonInfo = { externalId: "s1", seasonNumber: 1, name: "Season 1" };
	const created = await metadataPersistenceRepository.createSeasonAndEpisode({ metadataId: show.id, seasonInfo });
	if (!created?.season) throw new Error("season was not created");
	await insertEpisodes(db.client(), [
		{ seasonId: created.season.id, episodeNumber: 1, episodeType: "special", title: "Special 1", stableKey: "episode:special-1" },
	]);

	const result = await metadataPersistenceRepository.createSeasonAndEpisode({
		metadataId: show.id,
		seasonInfo,
		episodeInfo: { externalId: "e1", seasonNumber: 1, episodeNumber: 1, name: "Regular 1" },
	});

	expect(result?.episodeCreated).toBe(true);
});
