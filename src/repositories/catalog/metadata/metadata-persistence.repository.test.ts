import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, inArray } from "drizzle-orm";
import { DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { insertEpisodes, insertMetadata } from "../../../../tests/helpers/rows.fixture";
import { metadataPersistenceRepository } from "./metadata-persistence.repository";

/** Test database with statement counting enabled, for the write-batching assertions. */
function useCountedTestDatabase() {
	let factory: DatabaseFactory | undefined;
	let tempDir = "";
	let spies: Array<{ mockRestore(): void }> = [];
	const current = (): DatabaseFactory => {
		if (!factory) throw new Error("The test database is only available inside a test");

		return factory;
	};

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-test-db-"));
		factory = new DatabaseFactory(join(tempDir, "test.sqlite"), { queryStats: true });
		factory.migrate();
		spies = [
			spyOn(databaseFactory, "getClient").mockImplementation((options) => current().getClient(options)),
			spyOn(databaseFactory, "transaction").mockImplementation((callback, options) => current().transaction(callback, options)),
		];
	});

	afterEach(() => {
		for (const spy of spies.splice(0)) spy.mockRestore();
		factory = undefined;
		removeTreeSync(tempDir);
	});

	return {
		client: () => current().getClient(),
		statements: () => current().getQueryStats().queryCount,
		reset: () => current().resetQueryStats(),
	};
}

const db = useCountedTestDatabase();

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

async function storedCastOrder(metadataId: string): Promise<number> {
	const [row] = await db
		.client()
		.select({ value: schema.metadata.castOrder })
		.from(schema.metadata)
		.where(eq(schema.metadata.id, metadataId));
	if (!row) throw new Error(`metadata ${metadataId} is missing`);

	return row.value;
}

test("a credit sync keeps the stored cast order in step with the cast rows", async () => {
	const metadataId = await insertMovie();
	const base = { externalId: "603", title: "Kept title", releaseDate: "2001-01-01" };

	await metadataPersistenceRepository.syncCredits(metadataId, "tmdb", {
		...base,
		cast: [
			{ id: "10", name: "Third", role: "Actor", character: "Third", order: 3 },
			{ id: "11", name: "First", role: "Actor", character: "First", order: 1 },
		],
	});
	expect(await storedCastOrder(metadataId)).toBe(1);

	await metadataPersistenceRepository.syncCredits(metadataId, "tmdb", {
		...base,
		cast: [{ id: "10", name: "Third", role: "Actor", character: "Third", order: 5 }],
	});
	expect(await storedCastOrder(metadataId)).toBe(5);

	await metadataPersistenceRepository.syncCredits(metadataId, "tmdb", { ...base, cast: [] });
	expect(await storedCastOrder(metadataId)).toBe(9_999);
});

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

test("an episode that already exists is not reported as newly created", async () => {
	const [show] = await insertMetadata(db.client(), [
		{ stableKey: "show:existing-episode", title: "Show", type: "tv_show", releaseDate: "2001-01-01" },
	]);
	if (!show) throw new Error("metadata insert returned no row");
	const seasonInfo = { externalId: "s1", seasonNumber: 1, name: "Season 1" };
	const episodeInfo = { externalId: "e1", seasonNumber: 1, episodeNumber: 1, name: "Regular 1" };
	await metadataPersistenceRepository.createSeasonAndEpisode({ metadataId: show.id, seasonInfo, episodeInfo });

	const again = await metadataPersistenceRepository.createSeasonAndEpisode({ metadataId: show.id, seasonInfo, episodeInfo });

	expect(again?.episodeCreated).toBe(false);
	expect(again?.episode).toMatchObject({ title: "Regular 1" });
});

test("replacing thirty tags links each distinct name once in three statements", async () => {
	const metadataId = await insertMovie();
	const names = Array.from({ length: 30 }, (_, index) => `tag-${String(index).padStart(2, "0")}`);
	await db.client().insert(schema.keywords).values({ id: "keyword-old", stableKey: "keyword:local:old-tag", name: "old-tag" });
	await db.client().insert(schema.metadataKeywords).values({ metadataId, keywordId: "keyword-old" });

	db.reset();
	await metadataPersistenceRepository.replaceKeywords(metadataId, [...names, "tag-00", "tag-07"]);
	const statements = db.statements();

	const keywordRows = await db
		.client()
		.select({ name: schema.keywords.name })
		.from(schema.keywords)
		.where(inArray(schema.keywords.name, ["old-tag", ...names]))
		.orderBy(schema.keywords.name);
	const linkedNames = await db
		.client()
		.select({ name: schema.keywords.name })
		.from(schema.metadataKeywords)
		.innerJoin(schema.keywords, eq(schema.metadataKeywords.keywordId, schema.keywords.id))
		.where(eq(schema.metadataKeywords.metadataId, metadataId))
		.orderBy(schema.keywords.name);

	expect(keywordRows.map((row) => row.name)).toEqual(["old-tag", ...names]);
	expect(linkedNames.map((row) => row.name)).toEqual(names);
	expect(statements).toBe(3);
});
