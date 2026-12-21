import { beforeEach, describe, expect, test } from "bun:test";

import { adminStatsRepository } from "@/repositories/admin/admin-stats.repository";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { insertMetadata } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { insertMetadataRows } from "./metadata-merge-split.repository";
import { metadataMergeRepository } from "./metadata-merge.repository";
import { metadataPersistenceRepository } from "./metadata-persistence.repository";
import {
	applyMetadataStats,
	findMetadataStatsDrift,
	getCatalogMetadataStats,
	hasCatalogMetadataStats,
	initializeCatalogMetadataStatsCache,
	rebuildMetadataStats,
	resetCatalogMetadataStatsCache,
} from "./metadata-stats.repository";
import { metadataRepository } from "./metadata.repository";

const db = useTestDatabase();

// Each test gets a fresh database, so the boot-time presence cache must start empty.
beforeEach(() => resetCatalogMetadataStatsCache());

const LOW_CONFIDENCE_MOVIE = {
	id: "meta-movie",
	stableKey: "movie",
	title: "Heat",
	type: "movie" as const,
	releaseDate: "1995-12-15",
	matchScore: 0.5,
	hasMissingTranslation: false,
};

const CONFIDENT_SHOW = {
	id: "meta-show",
	stableKey: "show",
	title: "Show",
	type: "tv_show" as const,
	releaseDate: "2000-01-01",
	matchScore: 0.9,
	hasMissingTranslation: true,
};

const EXPECTED_SEED_SUMMARY = {
	totalCount: 2,
	moviesCount: 1,
	tvShowsCount: 1,
	lowConfidenceCount: 1,
	missingTranslationCount: 1,
};

async function seedBothRows(): Promise<void> {
	await insertMetadata(db.client(), [LOW_CONFIDENCE_MOVIE, CONFIDENT_SHOW]);
}

describe("catalog metadata statistics presence and rebuild", () => {
	test("leaves deltas out until the boot rebuild creates the summary", async () => {
		await seedBothRows();
		await applyMetadataStats([{ type: "movie", matchScore: 0.5, hasMissingTranslation: false }], 1);

		expect(await getCatalogMetadataStats()).toBeUndefined();

		await rebuildMetadataStats();

		expect(await getCatalogMetadataStats()).toEqual(EXPECTED_SEED_SUMMARY);
	});

	test("probes the summary row once across the boot check when the summary is absent", async () => {
		const sqlite = db.sqlite();
		const originalQuery = sqlite.query.bind(sqlite);
		const queries = stubMethod(sqlite, "query", (sql: string) => originalQuery(sql));
		let present: boolean;
		try {
			present = await hasCatalogMetadataStats();
			await initializeCatalogMetadataStatsCache();
			expect(await hasCatalogMetadataStats()).toBe(false);
		} finally {
			queries.restore();
		}

		expect(present).toBe(false);
		const presenceSelects = queries.calls.filter(([sql]) => {
			const statement = String(sql).toLowerCase();
			return statement.startsWith("select") && statement.includes("catalog_metadata_stats");
		});
		expect(presenceSelects.length).toBe(1);
	});

	test("probes the summary row once across the boot check when the summary is present", async () => {
		await rebuildMetadataStats();
		resetCatalogMetadataStatsCache();

		const sqlite = db.sqlite();
		const originalQuery = sqlite.query.bind(sqlite);
		const queries = stubMethod(sqlite, "query", (sql: string) => originalQuery(sql));
		let present: boolean;
		try {
			present = await hasCatalogMetadataStats();
			await initializeCatalogMetadataStatsCache();
			expect(await hasCatalogMetadataStats()).toBe(true);
		} finally {
			queries.restore();
		}

		expect(present).toBe(true);
		const presenceSelects = queries.calls.filter(([sql]) => {
			const statement = String(sql).toLowerCase();
			return statement.startsWith("select") && statement.includes("catalog_metadata_stats");
		});
		expect(presenceSelects.length).toBe(1);
	});

	test("rebuilds every counter from the current metadata rows", async () => {
		await insertMetadata(db.client(), [
			LOW_CONFIDENCE_MOVIE,
			CONFIDENT_SHOW,
			{
				id: "meta-unscored",
				stableKey: "unscored",
				title: "Unscored",
				type: "movie",
				releaseDate: "2020-01-01",
			},
		]);

		await rebuildMetadataStats();

		expect(await getCatalogMetadataStats()).toEqual({ ...EXPECTED_SEED_SUMMARY, totalCount: 3, moviesCount: 2 });
	});
});

describe("catalog metadata statistics writer paths", () => {
	test("counts a title created through the local metadata writer", async () => {
		await rebuildMetadataStats();

		await metadataRepository.createAndRead({ title: "Heat", type: "movie", releaseDate: "1995-12-15", matchScore: 0.5 });

		expect(await getCatalogMetadataStats()).toEqual({
			totalCount: 1,
			moviesCount: 1,
			tvShowsCount: 0,
			lowConfidenceCount: 1,
			missingTranslationCount: 0,
		});
		expect(await findMetadataStatsDrift()).toMatchObject({ count: 0 });
	});

	test("counts a title created from a provider result", async () => {
		await rebuildMetadataStats();

		await metadataPersistenceRepository.createProviderMetadata({
			type: "movie",
			providerName: "tmdb",
			metadata: { externalId: "603", title: "Heat", releaseDate: "1995-12-15", hasMissingTranslation: true },
			matchScore: 0.5,
		});

		expect(await getCatalogMetadataStats()).toEqual({
			totalCount: 1,
			moviesCount: 1,
			tvShowsCount: 0,
			lowConfidenceCount: 1,
			missingTranslationCount: 1,
		});
		expect(await findMetadataStatsDrift()).toMatchObject({ count: 0 });
	});

	test("moves the counters when an edit changes type, confidence and translation", async () => {
		await seedBothRows();
		await rebuildMetadataStats();

		await metadataRepository.updateAndRead("meta-movie", {
			type: "tv_show",
			matchScore: 0.95,
			hasMissingTranslation: true,
		});

		expect(await getCatalogMetadataStats()).toEqual({
			totalCount: 2,
			moviesCount: 0,
			tvShowsCount: 2,
			lowConfidenceCount: 0,
			missingTranslationCount: 2,
		});
		expect(await findMetadataStatsDrift()).toMatchObject({ count: 0 });
	});

	test("raises the translation counter when a season sync flags a title", async () => {
		await seedBothRows();
		await rebuildMetadataStats();

		await metadataRepository.flagMissingTranslation("meta-movie");

		expect(await getCatalogMetadataStats()).toMatchObject({ missingTranslationCount: 2, totalCount: 2 });
		expect(await findMetadataStatsDrift()).toMatchObject({ count: 0 });
	});

	test("leaves the translation counter unchanged when a season sync flags an already flagged title", async () => {
		await seedBothRows();
		await rebuildMetadataStats();

		await metadataRepository.flagMissingTranslation("meta-show");
		await metadataRepository.flagMissingTranslation("meta-show");

		expect(await getCatalogMetadataStats()).toEqual(EXPECTED_SEED_SUMMARY);
		expect(await findMetadataStatsDrift()).toMatchObject({ count: 0 });
	});

	test("leaves every counter unchanged when a season sync flags a missing title", async () => {
		await seedBothRows();
		await rebuildMetadataStats();

		await metadataRepository.flagMissingTranslation("meta-missing");

		expect(await getCatalogMetadataStats()).toEqual(EXPECTED_SEED_SUMMARY);
		expect(await findMetadataStatsDrift()).toMatchObject({ count: 0 });
	});

	test("leaves every counter unchanged when an edit targets a missing title", async () => {
		await seedBothRows();
		await rebuildMetadataStats();

		await metadataRepository.updateAndRead("meta-missing", { overview: "Ghost", matchScore: 0.1 });

		expect(await getCatalogMetadataStats()).toEqual(EXPECTED_SEED_SUMMARY);
		expect(await findMetadataStatsDrift()).toMatchObject({ count: 0 });
	});

	test("clears low confidence when a provider rematch raises the score", async () => {
		await seedBothRows();
		await rebuildMetadataStats();

		await metadataPersistenceRepository.rematchProviderMetadata({
			metadataId: "meta-movie",
			type: "movie",
			providerName: "tmdb",
			metadata: { externalId: "603", title: "Heat", releaseDate: "1995-12-15", hasMissingTranslation: false },
			matchScore: 1,
		});

		expect(await getCatalogMetadataStats()).toEqual({
			...EXPECTED_SEED_SUMMARY,
			lowConfidenceCount: 0,
			missingTranslationCount: 1,
		});
		expect(await findMetadataStatsDrift()).toMatchObject({ count: 0 });
	});
});

describe("catalog metadata statistics removal paths", () => {
	test("removes a title's counters when it is deleted with its media files", async () => {
		await seedBothRows();
		await rebuildMetadataStats();

		await metadataRepository.deleteAndGetCleanup("meta-movie");

		expect(await getCatalogMetadataStats()).toEqual({
			totalCount: 1,
			moviesCount: 0,
			tvShowsCount: 1,
			lowConfidenceCount: 0,
			missingTranslationCount: 1,
		});
		expect(await findMetadataStatsDrift()).toMatchObject({ count: 0 });
	});

	test("removes the counters of an orphan purged from the catalog", async () => {
		await seedBothRows();
		await rebuildMetadataStats();

		expect(await metadataRepository.deleteOrphansByIds(["meta-show"])).toBe(1);

		expect(await getCatalogMetadataStats()).toEqual({
			totalCount: 1,
			moviesCount: 1,
			tvShowsCount: 0,
			lowConfidenceCount: 1,
			missingTranslationCount: 0,
		});
		expect(await findMetadataStatsDrift()).toMatchObject({ count: 0 });
	});

	test("removes only the merged source title's counters", async () => {
		await seedBothRows();
		await rebuildMetadataStats();

		await metadataMergeRepository.merge("meta-movie", "meta-show", "movie");

		expect(await getCatalogMetadataStats()).toEqual({
			totalCount: 1,
			moviesCount: 1,
			tvShowsCount: 0,
			lowConfidenceCount: 1,
			missingTranslationCount: 0,
		});
		expect(await findMetadataStatsDrift()).toMatchObject({ count: 0 });
	});

	test("counts titles inserted by a metadata split", async () => {
		await rebuildMetadataStats();

		await insertMetadataRows([
			{
				id: "split-show",
				stableKey: "split-show",
				title: "Split",
				type: "tv_show",
				releaseDate: "2020-01-01",
				primaryProviderId: null,
			},
		]);

		expect(await getCatalogMetadataStats()).toEqual({
			totalCount: 1,
			moviesCount: 0,
			tvShowsCount: 1,
			lowConfidenceCount: 0,
			missingTranslationCount: 0,
		});
		expect(await findMetadataStatsDrift()).toMatchObject({ count: 0 });
	});
});

describe("catalog metadata statistics reads", () => {
	test("counts every live title while the summary is absent", async () => {
		await seedBothRows();

		expect(await adminStatsRepository.getMetadataStats()).toEqual(EXPECTED_SEED_SUMMARY);
	});

	test("reads the summary once the boot rebuild has seeded it", async () => {
		await seedBothRows();
		await rebuildMetadataStats();
		// Make the two sources disagree: the dashboard must report the summary row.
		await applyMetadataStats([{ type: "movie", matchScore: 0.5, hasMissingTranslation: false }], 1);

		expect(await adminStatsRepository.getMetadataStats()).toEqual({
			...EXPECTED_SEED_SUMMARY,
			totalCount: 3,
			moviesCount: 2,
			lowConfidenceCount: 2,
		});
	});

	test("reports counters that disagree with the live metadata rows", async () => {
		await rebuildMetadataStats();
		await insertMetadata(db.client(), LOW_CONFIDENCE_MOVIE);

		expect(await findMetadataStatsDrift()).toEqual({
			count: 3,
			differences: ["totalCount: summary 0, live 1", "moviesCount: summary 0, live 1", "lowConfidenceCount: summary 0, live 1"],
		});

		await rebuildMetadataStats();

		expect(await findMetadataStatsDrift()).toEqual({ count: 0, differences: [] });
	});

	test("reports a counter inflated past the live rows and repairs it on rebuild", async () => {
		await seedBothRows();
		await rebuildMetadataStats();
		await applyMetadataStats([{ type: "movie", matchScore: 0.5, hasMissingTranslation: false }], 1);

		expect(await findMetadataStatsDrift()).toEqual({
			count: 3,
			differences: ["totalCount: summary 3, live 2", "moviesCount: summary 2, live 1", "lowConfidenceCount: summary 2, live 1"],
		});

		await rebuildMetadataStats();

		expect(await findMetadataStatsDrift()).toEqual({ count: 0, differences: [] });
		expect(await getCatalogMetadataStats()).toEqual(EXPECTED_SEED_SUMMARY);
	});
});
