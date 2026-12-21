import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { HOUR } from "@/config/server/server.constants";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { RecommendationFeatureStats } from "@/utils/recommendation/recommendation-feature.utils";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import {
	insertCollections,
	insertGenres,
	insertKeywords,
	insertMetadata,
	insertMetadataCast,
	insertMetadataCrew,
	insertPeople,
} from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { findRecommendationCandidates, findRecommendationFeatureRows } from "./discover-recommendations.reader";
import {
	clearRecommendationFeatureStats,
	findCrewRoleWeights,
	findRecommendationCensus,
	findRecommendationFeatureStats,
	markRecommendationFeatureCensusDirty,
	peekRecommendationCensusRefresh,
	readRecommendationFeatureStatsAsync,
} from "./recommendation-census.reader";
import { recommendationCensusStore } from "./recommendation-census.store";

const db = useTestDatabase();

const DIRECTOR_ID = "director-person";

/** Five shows with media, each crediting one director under a provider's own (non-English) job name. */
async function seedShows(client: ReturnType<typeof db.client>): Promise<void> {
	await insertPeople(client, { id: DIRECTOR_ID, stableKey: DIRECTOR_ID, name: "Anna Reżyser" });
	for (let index = 0; index < 5; index += 1) {
		const id = `show-${index}`;
		await insertMetadata(client, {
			id,
			stableKey: id,
			title: `Show ${index}`,
			type: "tv_show",
			releaseDate: "2020-01-01",
			latestMediaCreatedAt: new Date("2026-01-01"),
		});
		const personId = index < 2 ? DIRECTOR_ID : `director-${index}`;
		if (index >= 2) await insertPeople(client, { id: personId, stableKey: personId, name: `Director ${index}` });
		await insertMetadataCrew(client, { metadataId: id, personId, job: "Reżyseria", department: "Reżyseria" });
	}
}

async function seedOneGenreTitle(): Promise<void> {
	const client = db.client();
	await insertGenres(client, { id: "genre-drama", stableKey: "genre-drama", name: "Drama" });
	await insertMetadata(client, {
		id: "title-1",
		stableKey: "title-1",
		title: "Title 1",
		type: "movie",
		releaseDate: "2020-01-01",
	});
	await client.insert(schema.metadataGenres).values({ metadataId: "title-1", genreId: "genre-drama" });
}

function snapshotStats(): RecommendationFeatureStats {
	return {
		totalTitles: 99,
		documentFrequency: new Map([["genre\u0000genre-drama", 42]]),
		globalMeanRating: 7.25,
		keywordConcentration: new Map(),
		roleWeights: new Map(),
	};
}

beforeEach(() => {
	clearRecommendationFeatureStats();
});

describe("crew credits without assumed job names", () => {
	test("weighs a provider's own job name by how every title of the type credits it once", async () => {
		await seedShows(db.client());

		const stats = findRecommendationFeatureStats();

		expect([...(stats.roleWeights ?? [])]).toEqual([["Reżyseria", 1]]);
		expect(stats.documentFrequency.get("credit\u0000director-person")).toBe(2);
	});

	test("counts a person once per title when two kept jobs credit them", async () => {
		const client = db.client();
		await insertPeople(client, { id: "one-role", stableKey: "one-role", name: "One Role" });
		await insertPeople(client, { id: "two-roles", stableKey: "two-roles", name: "Two Roles" });
		for (const id of ["show-0", "show-1"]) {
			await insertMetadata(client, {
				id,
				stableKey: id,
				title: id,
				type: "tv_show",
				releaseDate: "2020-01-01",
				latestMediaCreatedAt: new Date("2026-01-01"),
			});
		}
		await insertMetadataCrew(client, { metadataId: "show-0", personId: "one-role", job: "Director", department: "Crew" });
		await insertMetadataCrew(client, { metadataId: "show-1", personId: "one-role", job: "Director", department: "Crew" });
		await insertMetadataCrew(client, { metadataId: "show-0", personId: "two-roles", job: "Director", department: "Crew" });
		await insertMetadataCrew(client, { metadataId: "show-0", personId: "two-roles", job: "Writer", department: "Crew" });

		const stats = findRecommendationFeatureStats();

		expect(stats.documentFrequency.get("credit\u0000one-role")).toBe(2);
		expect(stats.documentFrequency.get("credit\u0000two-roles")).toBe(1);
	});

	test("leaves out a job that only one title in five credits", async () => {
		const client = db.client();
		await seedShows(client);
		await insertPeople(client, { id: "publicist", stableKey: "publicist", name: "Unit Publicist" });
		await insertMetadataCrew(client, { metadataId: "show-0", personId: "publicist", job: "Publicity", department: "Crew" });

		const stats = findRecommendationFeatureStats();

		expect(stats.roleWeights?.has("Publicity")).toBeFalse();
	});

	test("leaves out a job a title shares among a crowd", async () => {
		const client = db.client();
		await seedShows(client);
		for (let show = 0; show < 5; show += 1) {
			for (let person = 0; person < 10; person += 1) {
				const id = `stunt-${show}-${person}`;
				await insertPeople(client, { id, stableKey: id, name: `Stunt ${id}` });
				await insertMetadataCrew(client, { metadataId: `show-${show}`, personId: id, job: "Stunts", department: "Crew" });
			}
		}

		const stats = findRecommendationFeatureStats();

		// Every show has the job, but ten people hold it: 1 / 10.
		expect(stats.roleWeights?.has("Stunts")).toBeFalse();
	});

	test("reads a kept credit with the provider's job name as its role", async () => {
		await seedShows(db.client());

		const rows = findRecommendationFeatureRows(["show-0"], ["Reżyseria"]);

		expect(rows).toEqual([{ metadataId: "show-0", kind: "credit", id: DIRECTOR_ID, label: "Anna Reżyser", role: "Reżyseria" }]);
	});

	test("finds candidates through a shared credit in a kept job", async () => {
		await seedShows(db.client());

		const candidates = findRecommendationCandidates({
			features: [{ kind: "credit", id: DIRECTOR_ID }],
			excludeIds: ["show-0"],
			limit: 10,
			creditRoles: ["Reżyseria"],
		});

		expect(candidates.map((row) => row.id)).toEqual(["show-1"]);
	});
});

describe("document frequency census", () => {
	test("counts each title once per feature across kinds, kept jobs and unicode ids", async () => {
		const client = db.client();
		await insertGenres(client, { id: "genre-drama", stableKey: "genre-drama", name: "Drama" });
		await insertGenres(client, { id: "genre-日本語🎬", stableKey: "genre-日本語🎬", name: "日本語" });
		await insertKeywords(client, { id: "keyword-space", stableKey: "keyword-space", name: "Space" });
		await insertKeywords(client, { id: "keyword-øya", stableKey: "keyword-øya", name: "Øya" });
		await insertCollections(client, { id: "collection-saga", stableKey: "collection:saga", name: "Saga" });
		await insertPeople(client, { id: "shared-person", stableKey: "shared-person", name: "Shared Person" });
		await insertPeople(client, { id: "director-b", stableKey: "director-b", name: "Director B" });
		await insertPeople(client, { id: "cast-only", stableKey: "cast-only", name: "Cast Only" });
		for (const id of ["movie-1", "movie-2", "movie-3"]) {
			await insertMetadata(client, { id, stableKey: id, title: id, type: "movie", releaseDate: "2020-01-01" });
		}
		await client.insert(schema.metadataGenres).values([
			{ metadataId: "movie-1", genreId: "genre-日本語🎬" },
			{ metadataId: "movie-2", genreId: "genre-日本語🎬" },
			{ metadataId: "movie-3", genreId: "genre-drama" },
		]);
		await client.insert(schema.metadataKeywords).values([
			{ metadataId: "movie-1", keywordId: "keyword-øya" },
			{ metadataId: "movie-2", keywordId: "keyword-øya" },
			{ metadataId: "movie-2", keywordId: "keyword-space" },
		]);
		await client.insert(schema.metadataCollections).values([
			{ metadataId: "movie-1", collectionId: "collection-saga" },
			{ metadataId: "movie-2", collectionId: "collection-saga" },
		]);
		await insertMetadataCast(client, { metadataId: "movie-1", personId: "shared-person", role: "Lead", sortOrder: 0 });
		await insertMetadataCast(client, { metadataId: "movie-2", personId: "shared-person", role: "Lead", sortOrder: 0 });
		await insertMetadataCast(client, { metadataId: "movie-1", personId: "cast-only", role: "Support", sortOrder: 1 });
		// Director credits every movie once; Writer credits movie-1, where shared-person is already the director.
		await insertMetadataCrew(client, { metadataId: "movie-1", personId: "shared-person", job: "Director", department: "Crew" });
		await insertMetadataCrew(client, { metadataId: "movie-2", personId: "shared-person", job: "Director", department: "Crew" });
		await insertMetadataCrew(client, { metadataId: "movie-3", personId: "director-b", job: "Director", department: "Crew" });
		await insertMetadataCrew(client, { metadataId: "movie-1", personId: "shared-person", job: "Writer", department: "Crew" });

		const stats = findRecommendationFeatureStats();

		expect(stats.documentFrequency.size).toBe(9);
		expect(stats.documentFrequency.get("cast\u0000cast-only")).toBe(1);
		expect(stats.documentFrequency.get("cast\u0000shared-person")).toBe(2);
		expect(stats.documentFrequency.get("collection\u0000collection-saga")).toBe(2);
		expect(stats.documentFrequency.get("credit\u0000director-b")).toBe(1);
		expect(stats.documentFrequency.get("credit\u0000shared-person")).toBe(2);
		expect(stats.documentFrequency.get("genre\u0000genre-drama")).toBe(1);
		expect(stats.documentFrequency.get("genre\u0000genre-日本語🎬")).toBe(2);
		expect(stats.documentFrequency.get("keyword\u0000keyword-space")).toBe(1);
		expect(stats.documentFrequency.get("keyword\u0000keyword-øya")).toBe(2);
	});
});

describe("crew job weights across title types", () => {
	test("keeps each job at its best type when two types credit it differently", async () => {
		const client = db.client();
		for (const [id, type] of [
			["movie-0", "movie"],
			["movie-1", "movie"],
			["movie-2", "movie"],
			["movie-3", "movie"],
			["show-0", "tv_show"],
			["show-1", "tv_show"],
		] as const) {
			await insertMetadata(client, {
				id,
				stableKey: id,
				title: id,
				type,
				releaseDate: "2020-01-01",
			});
		}
		for (let index = 0; index < 13; index += 1) {
			const id = `person-${index}`;
			await insertPeople(client, { id, stableKey: id, name: `Person ${index}` });
		}
		// Director: 4/4 movies credit once (1.00), 1/2 shows once (0.50).
		for (let index = 0; index < 4; index += 1) {
			await insertMetadataCrew(client, { metadataId: `movie-${index}`, personId: `person-${index}`, job: "Director", department: "Crew" });
		}
		await insertMetadataCrew(client, { metadataId: "show-0", personId: "person-4", job: "Director", department: "Crew" });
		// Writer: only movie-0 has it (0.25), both shows have two writers each (0.50).
		await insertMetadataCrew(client, { metadataId: "movie-0", personId: "person-5", job: "Writer", department: "Crew" });
		for (const [metadataId, personId] of [
			["show-0", "person-6"],
			["show-0", "person-7"],
			["show-1", "person-8"],
			["show-1", "person-9"],
		] as const) {
			await insertMetadataCrew(client, { metadataId, personId, job: "Writer", department: "Crew" });
		}
		// Publicity appears on one of two shows with three people: 0.5 / 3 < 0.25.
		for (const personId of ["person-10", "person-11", "person-12"]) {
			await insertMetadataCrew(client, { metadataId: "show-0", personId, job: "Publicity", department: "Crew" });
		}

		const weights = findCrewRoleWeights();

		expect(weights).toEqual(
			new Map([
				["Director", 1],
				["Writer", 0.5],
			]),
		);
	});
});

describe("stale-while-revalidate census", () => {
	test("serves the stale census immediately after a write and replaces it after the background refresh", async () => {
		const client = db.client();
		const dramaKey = "genre\u0000genre-drama";
		await insertGenres(client, { id: "genre-drama", stableKey: "genre-drama", name: "Drama" });
		await insertMetadata(client, {
			id: "title-1",
			stableKey: "title-1",
			title: "Title 1",
			type: "movie",
			releaseDate: "2020-01-01",
		});
		await client.insert(schema.metadataGenres).values({ metadataId: "title-1", genreId: "genre-drama" });

		const before = findRecommendationCensus();
		expect(before.stats.documentFrequency.get(dramaKey)).toBe(1);

		await insertMetadata(client, {
			id: "title-2",
			stableKey: "title-2",
			title: "Title 2",
			type: "movie",
			releaseDate: "2020-01-01",
		});
		await client.insert(schema.metadataGenres).values({ metadataId: "title-2", genreId: "genre-drama" });
		markRecommendationFeatureCensusDirty();

		const stale = findRecommendationCensus();
		expect(stale.stats.documentFrequency.get(dramaKey)).toBe(1);
		expect(stale.generation).toBe(before.generation);

		await peekRecommendationCensusRefresh();

		const fresh = findRecommendationCensus();
		expect(fresh.stats.documentFrequency.get(dramaKey)).toBe(2);
		expect(fresh.generation).toBe(before.generation + 1);
	});

	test("coalesces several writes before the refresh into one generation bump", async () => {
		const client = db.client();
		await insertGenres(client, { id: "genre-comedy", stableKey: "genre-comedy", name: "Comedy" });
		await insertMetadata(client, {
			id: "title-1",
			stableKey: "title-1",
			title: "Title 1",
			type: "movie",
			releaseDate: "2020-01-01",
		});

		const before = findRecommendationCensus();
		markRecommendationFeatureCensusDirty();
		findRecommendationCensus();
		markRecommendationFeatureCensusDirty();
		findRecommendationCensus();

		await peekRecommendationCensusRefresh();

		expect(findRecommendationCensus().generation).toBe(before.generation + 1);
	});

	test("purges memory once after the background refresh completes, never on the cold request path", async () => {
		let purges = 0;
		const generationsAtPurge: number[] = [];
		mockModuleWithRealExports("@/utils/memory/mem.utils", {
			deferGarbagePurge: () => {
				purges += 1;
				generationsAtPurge.push(findRecommendationCensus().generation);
			},
		});
		try {
			await seedOneGenreTitle();

			// The cold census builds synchronously on the request path: no purge.
			const cold = findRecommendationCensus();
			expect(cold.stats.documentFrequency.get("genre\u0000genre-drama")).toBe(1);
			expect(purges).toBe(0);

			const client = db.client();
			await insertMetadata(client, {
				id: "title-2",
				stableKey: "title-2",
				title: "Title 2",
				type: "movie",
				releaseDate: "2020-01-01",
			});
			await client.insert(schema.metadataGenres).values({ metadataId: "title-2", genreId: "genre-drama" });
			markRecommendationFeatureCensusDirty();
			findRecommendationCensus();
			// The refresh has only been scheduled; the purge waits for its completion.
			expect(purges).toBe(0);

			await peekRecommendationCensusRefresh();

			expect(purges).toBe(1);
			expect(generationsAtPurge).toEqual([cold.generation + 1]);
			const fresh = findRecommendationCensus();
			expect(fresh.stats.documentFrequency.get("genre\u0000genre-drama")).toBe(2);
			expect(fresh.generation).toBe(cold.generation + 1);
			expect(purges).toBe(1);
		} finally {
			restoreModuleMocks();
		}
	});
});

describe("chunked recommendation census", () => {
	test("builds the same census asynchronously as synchronously on the same catalog", async () => {
		// Flush any snapshot save a previous case left in flight, so it cannot recreate the file after the clear below.
		await recommendationCensusStore.save(snapshotStats(), Date.now());
		clearRecommendationFeatureStats();

		const client = db.client();
		await seedShows(client);
		await insertGenres(client, { id: "genre-drama", stableKey: "genre-drama", name: "Drama" });
		await insertGenres(client, { id: "genre-comedy", stableKey: "genre-comedy", name: "Comedy" });
		await client.insert(schema.metadataGenres).values([
			{ metadataId: "show-0", genreId: "genre-drama" },
			{ metadataId: "show-1", genreId: "genre-drama" },
			{ metadataId: "show-2", genreId: "genre-comedy" },
		]);
		await insertKeywords(client, { id: "keyword-space", stableKey: "keyword-space", name: "Space" });
		await insertKeywords(client, { id: "keyword-mixed", stableKey: "keyword-mixed", name: "Mixed" });
		await client.insert(schema.metadataKeywords).values([
			{ metadataId: "show-0", keywordId: "keyword-space" },
			{ metadataId: "show-1", keywordId: "keyword-space" },
			{ metadataId: "show-1", keywordId: "keyword-mixed" },
			{ metadataId: "show-2", keywordId: "keyword-mixed" },
		]);
		await insertPeople(client, { id: "cast-1", stableKey: "cast-1", name: "Cast One" });
		await insertMetadataCast(client, { metadataId: "show-0", personId: "cast-1", role: "Lead", sortOrder: 0 });
		await insertMetadataCast(client, { metadataId: "show-1", personId: "cast-1", role: "Lead", sortOrder: 0 });
		await insertCollections(client, { id: "collection-saga", stableKey: "collection:saga", name: "Saga" });
		await client.insert(schema.metadataCollections).values({ metadataId: "show-0", collectionId: "collection-saga" });

		const syncStats = findRecommendationFeatureStats();
		await recommendationCensusStore.save(syncStats, Date.now());
		clearRecommendationFeatureStats();
		const asyncStats = await readRecommendationFeatureStatsAsync();

		expect(asyncStats.totalTitles).toBe(5);
		expect(asyncStats.globalMeanRating).toBe(6.5);
		expect(asyncStats.roleWeights).toEqual(new Map([["Reżyseria", 1]]));
		expect(asyncStats.documentFrequency.get("genre\u0000genre-drama")).toBe(2);
		expect(asyncStats.documentFrequency.get("genre\u0000genre-comedy")).toBe(1);
		expect(asyncStats.documentFrequency.get("keyword\u0000keyword-space")).toBe(2);
		expect(asyncStats.documentFrequency.get("cast\u0000cast-1")).toBe(2);
		expect(asyncStats.documentFrequency.get("credit\u0000director-person")).toBe(2);
		expect(asyncStats.documentFrequency.get("collection\u0000collection-saga")).toBe(1);
		expect(asyncStats.keywordConcentration?.get("keyword\u0000keyword-space")).toBe(1);
		// Both censuses read the same catalog through the same branch queries and per-row steps.
		expect(asyncStats).toEqual(syncStats);
	});

	test("keeps a job's weight at 1 when its first credit falls on a census page boundary", async () => {
		const client = db.client();
		for (let index = 0; index < 10; index += 1) {
			await insertMetadata(client, {
				id: `boundary-movie-${index}`,
				stableKey: `boundary-movie-${index}`,
				title: `Boundary Movie ${index}`,
				type: "movie",
				releaseDate: "2020-01-01",
			});
		}
		for (let index = 0; index < 500; index += 1) {
			await insertPeople(client, { id: `filler-person-${index}`, stableKey: `filler-person-${index}`, name: `Filler ${index}` });
		}
		await insertPeople(client, { id: "boundary-director", stableKey: "boundary-director", name: "Boundary Director" });

		// 499 filler people credit every movie (4,990) and a 500th credits nine of them:
		// 4,999 credits under "AAA Filler", which sorts before "Director", so the first
		// Director credit is the chunked pass's 5,000th row and its other nine credits
		// land on the next page. Dropping or repeating that boundary credit would move
		// Director off 10 titles in 10 credits, i.e. off a weight of exactly 1.
		const credits: Array<{ metadataId: string; personId: string; job: string; department: string }> = [];
		for (let person = 0; person < 499; person += 1) {
			for (let movie = 0; movie < 10; movie += 1) {
				credits.push({ metadataId: `boundary-movie-${movie}`, personId: `filler-person-${person}`, job: "AAA Filler", department: "Crew" });
			}
		}
		for (let movie = 0; movie < 9; movie += 1) {
			credits.push({ metadataId: `boundary-movie-${movie}`, personId: "filler-person-499", job: "AAA Filler", department: "Crew" });
		}
		for (let movie = 0; movie < 10; movie += 1) {
			credits.push({ metadataId: `boundary-movie-${movie}`, personId: "boundary-director", job: "Director", department: "Crew" });
		}
		for (let index = 0; index < credits.length; index += 200) {
			await client.insert(schema.metadataCrew).values(credits.slice(index, index + 200));
		}

		const asyncStats = await readRecommendationFeatureStatsAsync();

		expect(asyncStats.roleWeights).toEqual(new Map([["Director", 1]]));
	});
});

describe("persisted recommendation census", () => {
	let censusDirectory: string;

	beforeEach(() => {
		censusDirectory = mkdtempSync(join(tmpdir(), "rv-census-reader-"));
		recommendationCensusStore.setDirectory(() => censusDirectory);
		recommendationCensusStore.setClock(() => Date.now());
	});

	afterEach(() => {
		recommendationCensusStore.setDirectory(() => serverConfig.paths.cache);
		recommendationCensusStore.setClock(Date.now);
		rmSync(censusDirectory, { recursive: true, force: true });
	});

	test("serves a persisted snapshot without rebuilding the census", async () => {
		await seedOneGenreTitle();
		const stats = snapshotStats();
		await recommendationCensusStore.save(stats, Date.now());

		const census = findRecommendationCensus();

		// The catalog would give totalTitles 1 and a document frequency of 1.
		expect(census.stats.totalTitles).toBe(99);
		expect(census.stats.documentFrequency.get("genre\u0000genre-drama")).toBe(42);
		expect(peekRecommendationCensusRefresh()).toBeNull();
	});

	test("seeds crew role weights from the persisted snapshot when the census loads", async () => {
		await seedOneGenreTitle();
		await recommendationCensusStore.save({ ...snapshotStats(), roleWeights: new Map([["PersistedRole", 0.75]]) }, Date.now());

		findRecommendationCensus();

		// The catalog has no crew credits, so a catalog scan could only return an empty map.
		expect(findCrewRoleWeights()).toEqual(new Map([["PersistedRole", 0.75]]));
	});

	test("seeds crew role weights from the persisted snapshot on a cold crew lookup", async () => {
		await seedOneGenreTitle();
		await recommendationCensusStore.save({ ...snapshotStats(), roleWeights: new Map([["PersistedRole", 0.75]]) }, Date.now());

		expect(findCrewRoleWeights()).toEqual(new Map([["PersistedRole", 0.75]]));
	});

	test("drops seeded crew role weights when the census stats are cleared", async () => {
		await seedOneGenreTitle();
		await recommendationCensusStore.save({ ...snapshotStats(), roleWeights: new Map([["PersistedRole", 0.75]]) }, Date.now());
		expect(findCrewRoleWeights()).toEqual(new Map([["PersistedRole", 0.75]]));

		clearRecommendationFeatureStats();

		expect(findCrewRoleWeights()).toEqual(new Map<string, number>());
	});

	test("refreshes a stale persisted snapshot and replaces the file", async () => {
		await seedOneGenreTitle();
		const staleAt = Date.now() - 2 * HOUR;
		await recommendationCensusStore.save(snapshotStats(), staleAt);

		const census = findRecommendationCensus();
		expect(census.stats.totalTitles).toBe(99);

		const refresh = peekRecommendationCensusRefresh();
		if (refresh === null) throw new Error("expected a background refresh for the stale snapshot");
		await refresh;
		await recommendationCensusStore.save(census.stats, Date.now());

		const rebuilt = findRecommendationCensus();
		expect(rebuilt.stats.totalTitles).toBe(1);
		expect(rebuilt.stats.documentFrequency.get("genre\u0000genre-drama")).toBe(1);
		expect(rebuilt.generation).toBe(census.generation + 1);
		const loaded = recommendationCensusStore.load();
		expect(loaded !== null && loaded.generatedAt > staleAt).toBeTrue();
	});

	test("refreshes a snapshot invalidated by a write before it expires", async () => {
		await seedOneGenreTitle();
		await recommendationCensusStore.save(snapshotStats(), Date.now());
		markRecommendationFeatureCensusDirty();

		expect(recommendationCensusStore.load()?.stale).toBeTrue();

		const census = findRecommendationCensus();
		const refresh = peekRecommendationCensusRefresh();
		if (refresh === null) throw new Error("expected a background refresh for the invalidated snapshot");
		await refresh;

		await recommendationCensusStore.save(census.stats, Date.now());
		expect(recommendationCensusStore.load()?.stale).toBeFalse();
	});
});
