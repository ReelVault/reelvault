import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LogMeta } from "@reelvault/sdk/common";
import { eq, inArray } from "drizzle-orm";

import { DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { insertEpisodes, insertMetadata } from "../../../../tests/helpers/rows.fixture";
import { metadataPersistenceRepository } from "./metadata-persistence.repository";
import { logger } from "./metadata-tables.utils";

/** Test database with statement counting enabled, for the write-batching assertions. */
function useCountedTestDatabase() {
	let factory: DatabaseFactory | undefined;
	let tempDir = "";
	let spies: Array<{ mockRestore(): void }> = [];
	/** Write-transaction boundaries plus anything a test records between them, in order. */
	let events: string[] = [];
	const current = (): DatabaseFactory => {
		if (!factory) throw new Error("The test database is only available inside a test");

		return factory;
	};

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-test-db-"));
		events = [];
		factory = new DatabaseFactory(join(tempDir, "test.sqlite"), { queryStats: true });
		factory.migrate();
		spies = [
			spyOn(databaseFactory, "getClient").mockImplementation((options) => current().getClient(options)),
			spyOn(databaseFactory, "transaction").mockImplementation(async (callback, options) => {
				events.push("begin");
				const result = await current().transaction(callback, options);
				events.push("commit");

				return result;
			}),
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
		events: () => events,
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

async function storedSortKeys(metadataId: string): Promise<{ titleKey: string | null; sortTitleKey: string | null }> {
	const [row] = await db
		.client()
		.select({ titleKey: schema.metadata.titleKey, sortTitleKey: schema.metadata.sortTitleKey })
		.from(schema.metadata)
		.where(eq(schema.metadata.id, metadataId));

	return { titleKey: row?.titleKey ?? null, sortTitleKey: row?.sortTitleKey ?? null };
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
	expect(await storedSortKeys(metadataId)).toEqual({ titleKey: "kept title", sortTitleKey: "kept title" });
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

test("a rematch that changes the title stores the folded keys of the new title", async () => {
	const metadataId = await insertMovie();

	await metadataPersistenceRepository.rematchProviderMetadata({
		metadataId,
		type: "movie",
		providerName: "tmdb",
		metadata: { externalId: "603", title: "Łódź Śnieg", releaseDate: "1999-03-31" },
	});

	expect(await storedSortKeys(metadataId)).toEqual({ titleKey: "lodz snieg", sortTitleKey: "lodz snieg" });
});

test("a rematch keeps the folded sort key of a stored sort-title override when the title changes", async () => {
	const metadataId = await insertMovie();
	await db.client().update(schema.metadata).set({ sortTitle: "Żniwa" }).where(eq(schema.metadata.id, metadataId));

	await metadataPersistenceRepository.rematchProviderMetadata({
		metadataId,
		type: "movie",
		providerName: "tmdb",
		metadata: { externalId: "603", title: "Śnieg", releaseDate: "1999-03-31" },
	});

	expect(await storedSortKeys(metadataId)).toEqual({ titleKey: "snieg", sortTitleKey: "zniwa" });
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

/** One realistic provider payload: two cast credits, one crew credit, and every named-relation surface. */
function refreshPayload() {
	return {
		externalId: "603",
		title: "Kept title",
		releaseDate: "2001-01-01",
		cast: [
			{ id: "10", name: "First Actor", role: "Actor", character: "Hero", order: 0, popularity: 9 },
			{ id: "11", name: "Second Actor", role: "Actor", character: "Villain", order: 1, popularity: 8 },
		],
		crew: [{ id: "20", name: "The Director", job: "Director", department: "Directing", popularity: 7 }],
		genres: [
			{ id: "g-drama", name: "Drama" },
			{ id: "g-thriller", name: "Thriller" },
		],
		keywords: [
			{ id: "k-one", name: "one" },
			{ id: "k-two", name: "two" },
		],
		productionCompanies: [{ id: "c-one", name: "Studio One" }],
		collection: [{ id: "col-one", name: "Kept Collection" }],
		ratings: [{ source: "imdb", value: 8, maxValue: 10, votes: 100 }],
	};
}

async function storedCastRows(metadataId: string) {
	return await db
		.client()
		.select({
			name: schema.people.name,
			role: schema.metadataCast.role,
			character: schema.metadataCast.character,
			sortOrder: schema.metadataCast.sortOrder,
		})
		.from(schema.metadataCast)
		.innerJoin(schema.people, eq(schema.metadataCast.personId, schema.people.id))
		.where(eq(schema.metadataCast.metadataId, metadataId))
		.orderBy(schema.metadataCast.sortOrder);
}

async function storedCrewRows(metadataId: string) {
	return await db
		.client()
		.select({ name: schema.people.name, job: schema.metadataCrew.job, department: schema.metadataCrew.department })
		.from(schema.metadataCrew)
		.innerJoin(schema.people, eq(schema.metadataCrew.personId, schema.people.id))
		.where(eq(schema.metadataCrew.metadataId, metadataId));
}

async function storedGenreNames(metadataId: string): Promise<string[]> {
	const rows = await db
		.client()
		.select({ name: schema.genres.name })
		.from(schema.metadataGenres)
		.innerJoin(schema.genres, eq(schema.metadataGenres.genreId, schema.genres.id))
		.where(eq(schema.metadataGenres.metadataId, metadataId))
		.orderBy(schema.genres.name);

	return rows.map((row) => row.name);
}

async function storedKeywordNames(metadataId: string): Promise<string[]> {
	const rows = await db
		.client()
		.select({ name: schema.keywords.name })
		.from(schema.metadataKeywords)
		.innerJoin(schema.keywords, eq(schema.metadataKeywords.keywordId, schema.keywords.id))
		.where(eq(schema.metadataKeywords.metadataId, metadataId))
		.orderBy(schema.keywords.name);

	return rows.map((row) => row.name);
}

async function storedCompanyNames(metadataId: string): Promise<string[]> {
	const rows = await db
		.client()
		.select({ name: schema.companies.name })
		.from(schema.metadataCompanies)
		.innerJoin(schema.companies, eq(schema.metadataCompanies.companyId, schema.companies.id))
		.where(eq(schema.metadataCompanies.metadataId, metadataId))
		.orderBy(schema.companies.name);

	return rows.map((row) => row.name);
}

async function storedCollectionRows(metadataId: string) {
	return await db
		.client()
		.select({ name: schema.collections.name, sortOrder: schema.metadataCollections.sortOrder })
		.from(schema.metadataCollections)
		.innerJoin(schema.collections, eq(schema.metadataCollections.collectionId, schema.collections.id))
		.where(eq(schema.metadataCollections.metadataId, metadataId));
}

const EXPECTED_CAST = [
	{ name: "First Actor", role: "Actor", character: "Hero", sortOrder: 0 },
	{ name: "Second Actor", role: "Actor", character: "Villain", sortOrder: 1 },
];
const EXPECTED_CREW = [{ name: "The Director", job: "Director", department: "Directing" }];

test("an unchanged credit and relation sync runs no writes and keeps the stored rows", async () => {
	const metadataId = await insertMovie();
	const payload = refreshPayload();
	await metadataPersistenceRepository.syncCredits(metadataId, "tmdb", payload);
	await metadataPersistenceRepository.syncMetadataRelations(metadataId, "tmdb", payload);

	expect(await storedCastRows(metadataId)).toEqual(EXPECTED_CAST);
	expect(await storedCrewRows(metadataId)).toEqual(EXPECTED_CREW);
	expect(await storedGenreNames(metadataId)).toEqual(["Drama", "Thriller"]);
	expect(await storedKeywordNames(metadataId)).toEqual(["one", "two"]);
	expect(await storedCompanyNames(metadataId)).toEqual(["Studio One"]);
	expect(await storedCollectionRows(metadataId)).toEqual([{ name: "Kept Collection", sortOrder: 0 }]);
	expect(await storedRatingValue(metadataId)).toBe(8);
	expect(await storedCastOrder(metadataId)).toBe(0);

	db.reset();
	await metadataPersistenceRepository.syncCredits(metadataId, "tmdb", payload);
	await metadataPersistenceRepository.syncMetadataRelations(metadataId, "tmdb", payload);
	const statements = db.statements();

	// Reads only: people select, cast and crew selects, one select per named
	// relation (three for collections) and the ratings select. Neither
	// derived-column refresh runs: cast rows and ratings are unchanged.
	expect(statements).toBe(10);
	expect(await storedCastRows(metadataId)).toEqual(EXPECTED_CAST);
	expect(await storedCrewRows(metadataId)).toEqual(EXPECTED_CREW);
	expect(await storedGenreNames(metadataId)).toEqual(["Drama", "Thriller"]);
	expect(await storedKeywordNames(metadataId)).toEqual(["one", "two"]);
	expect(await storedCompanyNames(metadataId)).toEqual(["Studio One"]);
	expect(await storedCollectionRows(metadataId)).toEqual([{ name: "Kept Collection", sortOrder: 0 }]);
	expect(await storedRatingValue(metadataId)).toBe(8);
});

test("a changed cast character rewrites the cast rows and keeps the crew rows", async () => {
	const metadataId = await insertMovie();
	await metadataPersistenceRepository.syncCredits(metadataId, "tmdb", refreshPayload());
	await metadataPersistenceRepository.syncMetadataRelations(metadataId, "tmdb", refreshPayload());

	const changed = refreshPayload();
	const [firstCast] = changed.cast;
	if (!firstCast) throw new Error("the refresh payload lost its first cast credit");
	firstCast.character = "Antihero";

	db.reset();
	await metadataPersistenceRepository.syncCredits(metadataId, "tmdb", changed);
	await metadataPersistenceRepository.syncMetadataRelations(metadataId, "tmdb", changed);
	const statements = db.statements();

	// The unchanged-refresh reads plus the cast delete, reinsert and its
	// cast-order refresh; crew, people and every named relation stay
	// read-only, and the unchanged ratings skip their refresh.
	expect(statements).toBe(13);
	expect(await storedCastRows(metadataId)).toEqual([
		{ name: "First Actor", role: "Actor", character: "Antihero", sortOrder: 0 },
		{ name: "Second Actor", role: "Actor", character: "Villain", sortOrder: 1 },
	]);
	expect(await storedCrewRows(metadataId)).toEqual(EXPECTED_CREW);
	expect(await storedGenreNames(metadataId)).toEqual(["Drama", "Thriller"]);
});

test("a renamed credit updates the person row and keeps the cast rows", async () => {
	const metadataId = await insertMovie();
	await metadataPersistenceRepository.syncCredits(metadataId, "tmdb", refreshPayload());

	const changed = refreshPayload();
	const [firstCast] = changed.cast;
	if (!firstCast) throw new Error("the refresh payload lost its first cast credit");
	firstCast.name = "First Actor Renamed";

	db.reset();
	await metadataPersistenceRepository.syncCredits(metadataId, "tmdb", changed);
	const statements = db.statements();

	// People/cast/crew reads and the one-person upsert. The cast rows are
	// unchanged, so the cast-order refresh does not run.
	expect(statements).toBe(4);

	const [person] = await db
		.client()
		.select({ name: schema.people.name, popularity: schema.people.popularity, gender: schema.people.gender })
		.from(schema.people)
		.where(eq(schema.people.name, "First Actor Renamed"));
	expect(person).toEqual({ name: "First Actor Renamed", popularity: 9, gender: null });
	expect(await storedCastRows(metadataId)).toEqual([
		{ name: "First Actor Renamed", role: "Actor", character: "Hero", sortOrder: 0 },
		{ name: "Second Actor", role: "Actor", character: "Villain", sortOrder: 1 },
	]);
	expect(await storedCrewRows(metadataId)).toEqual(EXPECTED_CREW);
});

test("a crew-only change rewrites the crew rows and skips the cast-order refresh", async () => {
	const metadataId = await insertMovie();
	await metadataPersistenceRepository.syncCredits(metadataId, "tmdb", refreshPayload());

	const changed = refreshPayload();
	const [director] = changed.crew;
	if (!director) throw new Error("the refresh payload lost its crew credit");
	director.department = "Production";

	db.reset();
	await metadataPersistenceRepository.syncCredits(metadataId, "tmdb", changed);
	const statements = db.statements();

	// People/cast/crew reads plus the crew delete and reinsert. The cast
	// rows are unchanged, so no cast-order refresh statement runs.
	expect(statements).toBe(5);
	expect(await storedCastOrder(metadataId)).toBe(0);
	expect(await storedCastRows(metadataId)).toEqual(EXPECTED_CAST);
	expect(await storedCrewRows(metadataId)).toEqual([{ name: "The Director", job: "Director", department: "Production" }]);
});

test("a locked cast keeps the stored cast rows and order under a different incoming cast", async () => {
	const metadataId = await insertMovie();
	await metadataPersistenceRepository.syncCredits(metadataId, "tmdb", refreshPayload());

	db.reset();
	await metadataPersistenceRepository.syncCredits(
		metadataId,
		"tmdb",
		{
			...refreshPayload(),
			cast: [{ id: "99", name: "Intruder", role: "Actor", character: "Fake", order: 0 }],
		},
		["cast"],
	);
	const statements = db.statements();

	// Crew-person and crew-row reads only: the locked cast is not read, and
	// no cast-order refresh runs.
	expect(statements).toBe(2);
	expect(await storedCastOrder(metadataId)).toBe(0);
	expect(await storedCastRows(metadataId)).toEqual(EXPECTED_CAST);
	expect(await storedCrewRows(metadataId)).toEqual(EXPECTED_CREW);
});

test("a rematch with an empty cast resets the stored cast order to the no-cast sentinel", async () => {
	const metadataId = await insertMovie();
	await metadataPersistenceRepository.syncCredits(metadataId, "tmdb", refreshPayload());
	expect(await storedCastOrder(metadataId)).toBe(0);

	await metadataPersistenceRepository.rematchProviderMetadata({
		metadataId,
		type: "movie",
		providerName: "tmdb",
		metadata: { externalId: "603", title: "Kept title", releaseDate: "2001-01-01", cast: [], crew: [] },
	});

	expect(await storedCastOrder(metadataId)).toBe(9_999);
	expect(await storedCastRows(metadataId)).toEqual([]);

	await metadataPersistenceRepository.rematchProviderMetadata({
		metadataId,
		type: "movie",
		providerName: "tmdb",
		metadata: {
			externalId: "603",
			title: "Kept title",
			releaseDate: "2001-01-01",
			cast: [{ id: "10", name: "First Actor", role: "Actor", character: "Hero", order: 2 }],
			crew: [],
		},
	});

	expect(await storedCastOrder(metadataId)).toBe(2);
	expect(await storedCastRows(metadataId)).toEqual([{ name: "First Actor", role: "Actor", character: "Hero", sortOrder: 2 }]);
});

test("reports the provider link after the write transaction commits", async () => {
	const logged: Array<{ message: string; meta: LogMeta | undefined }> = [];
	const logSpy = spyOn(logger, "info").mockImplementation((message, meta) => {
		db.events().push(`log:${message}`);
		logged.push({ message, meta });
	});
	try {
		const result = await metadataPersistenceRepository.createProviderMetadata({
			type: "movie",
			providerName: "tmdb",
			metadata: { externalId: "603", title: "Heat post-commit probe", releaseDate: "1995-12-15" },
		});
		const [stored] = await db
			.client()
			.select({ id: schema.metadata.id })
			.from(schema.metadata)
			.where(eq(schema.metadata.title, "Heat post-commit probe"));
		if (!stored) throw new Error("metadata row for the post-commit probe is missing");

		expect(db.events()).toEqual(["begin", "commit", "log:Metadata linked to providers"]);
		expect(stored.id).toBe(result.metadata.id);
		expect(logged).toEqual([{ message: "Metadata linked to providers", meta: { metadataId: stored.id, providers: ["tmdb"] } }]);
	} finally {
		logSpy.mockRestore();
	}
});
