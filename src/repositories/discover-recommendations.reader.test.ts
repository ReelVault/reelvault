import { beforeEach, describe, expect, test } from "bun:test";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { insertGenres, insertMetadata, insertMetadataCrew, insertPeople } from "../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../tests/helpers/test-database.helper";
import {
	clearRecommendationFeatureStats,
	findRecommendationCandidates,
	findRecommendationCensus,
	findRecommendationFeatureRows,
	findRecommendationFeatureStats,
	markRecommendationFeatureCensusDirty,
	peekRecommendationCensusRefresh,
} from "./discover-recommendations.reader";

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
});
