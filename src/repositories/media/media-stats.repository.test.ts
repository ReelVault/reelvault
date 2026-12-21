import { beforeEach, describe, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import {
	applyMediaFileSizeDelta,
	findMediaStatsDrift,
	getCatalogMediaStats,
	getLibraryMediaStats,
	hasCatalogMediaStats,
	initializeCatalogMediaStatsCache,
	rebuildMediaStats,
	resetCatalogMediaStatsCache,
} from "./media-stats.repository";

const db = useTestDatabase();

// Each test gets a fresh database, so the boot-time presence cache must start empty.
beforeEach(() => resetCatalogMediaStatsCache());

async function seedTargets(): Promise<void> {
	const client = db.client();
	await client.insert(schema.libraries).values({ id: "lib-1", name: "Library", type: "movies" });
	await client.insert(schema.metadata).values([
		{ id: "meta-movie", stableKey: "movie", title: "Heat", type: "movie", releaseDate: "1995-12-15" },
		{ id: "meta-show", stableKey: "show", title: "Show", type: "tv_show", releaseDate: "2000-01-01" },
	]);
	await client.insert(schema.movies).values({ id: "movie-1", stableKey: "movie-1", metadataId: "meta-movie" });
	await client.insert(schema.seasons).values({ id: "season-1", stableKey: "show-s1", metadataId: "meta-show", seasonNumber: 1 });
	await client.insert(schema.episodes).values({ id: "episode-1", stableKey: "show-s1e1", seasonId: "season-1", episodeNumber: 1 });
}

async function createMovieFile(overrides: { size?: number; qualityTag?: string | null } = {}): Promise<string> {
	const created = await mediaRepository.createWithStreams({
		libraryId: "lib-1",
		metadataId: "meta-movie",
		movieId: "movie-1",
		episodeId: null,
		filePath: "/media/heat.mkv",
		fileName: "heat.mkv",
		formatName: "matroska",
		duration: 3_600,
		size: overrides.size ?? 1_000,
		bitRate: null,
		source: null,
		edition: null,
		qualityTag: overrides.qualityTag ?? null,
		sourceMtimeMs: null,
		isEnabled: true,
		videoStreams: [],
		audioStreams: [],
	});

	return created.mediaFile.id;
}

const TECHNICAL_DATA = {
	formatName: "matroska",
	duration: 3_600,
	bitRate: null,
	source: null,
	edition: null,
	qualityTag: "1080p",
	videoStreams: [],
	audioStreams: [],
	subtitles: [],
};

describe("media statistics summary writes", () => {
	test("counts a media file inserted through the repository", async () => {
		await seedTargets();
		await rebuildMediaStats();
		await createMovieFile();

		expect(await getCatalogMediaStats()).toEqual({
			fileCount: 1,
			totalSize: 1_000,
			movieCount: 1,
			episodeCount: 0,
			qualityCount: 0,
		});
		const libraryStats = await getLibraryMediaStats(["lib-1"]);
		expect(libraryStats.get("lib-1")).toEqual({ fileCount: 1, totalSize: 1_000 });
	});

	test("applies the size and quality delta of a technical refresh", async () => {
		await seedTargets();
		await rebuildMediaStats();
		const mediaFileId = await createMovieFile();

		await mediaRepository.replaceTechnicalData({
			mediaFileId,
			data: TECHNICAL_DATA,
			size: 2_500,
			sourceMtimeMs: 123,
		});

		expect(await getCatalogMediaStats()).toMatchObject({ fileCount: 1, totalSize: 2_500, qualityCount: 1 });
		const libraryStats = await getLibraryMediaStats(["lib-1"]);
		expect(libraryStats.get("lib-1")).toEqual({ fileCount: 1, totalSize: 2_500 });
	});

	test("applies the quality delta of a direct edit", async () => {
		await seedTargets();
		await rebuildMediaStats();
		const mediaFileId = await createMovieFile();

		await mediaRepository.updateAndRead(mediaFileId, { qualityTag: "2160p" });

		expect(await getCatalogMediaStats()).toMatchObject({ fileCount: 1, qualityCount: 1 });
	});

	test("moves the movie and episode counters when a file is reassigned", async () => {
		await seedTargets();
		await rebuildMediaStats();
		const mediaFileId = await createMovieFile();

		await mediaRepository.reassign({
			mediaFileId,
			metadataId: "meta-show",
			movieId: null,
			episodeId: "episode-1",
		});

		expect(await getCatalogMediaStats()).toMatchObject({ fileCount: 1, movieCount: 0, episodeCount: 1 });
		const libraryStats = await getLibraryMediaStats(["lib-1"]);
		expect(libraryStats.get("lib-1")).toEqual({ fileCount: 1, totalSize: 1_000 });
	});

	test("removes the counters when the last media file is deleted", async () => {
		await seedTargets();
		await rebuildMediaStats();
		const mediaFileId = await createMovieFile();

		await mediaRepository.deleteByIds([mediaFileId]);

		expect(await getCatalogMediaStats()).toEqual({
			fileCount: 0,
			totalSize: 0,
			movieCount: 0,
			episodeCount: 0,
			qualityCount: 0,
		});
		const libraryStats = await getLibraryMediaStats(["lib-1"]);
		expect(libraryStats.get("lib-1")).toEqual({ fileCount: 0, totalSize: 0 });
	});
});

describe("catalog summary presence cache", () => {
	test("leaves deltas out until the boot rebuild creates the summary", async () => {
		await seedTargets();
		await createMovieFile();
		await applyMediaFileSizeDelta("lib-1", 500);

		expect(await getCatalogMediaStats()).toBeUndefined();

		await rebuildMediaStats();

		expect(await getCatalogMediaStats()).toEqual({
			fileCount: 1,
			totalSize: 1_000,
			movieCount: 1,
			episodeCount: 0,
			qualityCount: 0,
		});
	});

	test("probes the summary row once across the boot check when the summary is absent", async () => {
		await seedTargets();

		const sqlite = db.sqlite();
		const originalQuery = sqlite.query.bind(sqlite);
		const queries = stubMethod(sqlite, "query", (sql: string) => originalQuery(sql));
		let present: boolean;
		try {
			present = await hasCatalogMediaStats();
			await initializeCatalogMediaStatsCache();
			expect(await hasCatalogMediaStats()).toBe(false);
		} finally {
			queries.restore();
		}

		expect(present).toBe(false);
		const presenceSelects = queries.calls.filter(([sql]) => {
			const statement = String(sql).toLowerCase();
			return statement.startsWith("select") && statement.includes("catalog_media_stats");
		});
		expect(presenceSelects.length).toBe(1);
	});

	test("probes the summary row once across the boot check when the summary is present", async () => {
		await seedTargets();
		await rebuildMediaStats();
		resetCatalogMediaStatsCache();

		const sqlite = db.sqlite();
		const originalQuery = sqlite.query.bind(sqlite);
		const queries = stubMethod(sqlite, "query", (sql: string) => originalQuery(sql));
		let present: boolean;
		try {
			present = await hasCatalogMediaStats();
			await initializeCatalogMediaStatsCache();
			expect(await hasCatalogMediaStats()).toBe(true);
		} finally {
			queries.restore();
		}

		expect(present).toBe(true);
		const presenceSelects = queries.calls.filter(([sql]) => {
			const statement = String(sql).toLowerCase();
			return statement.startsWith("select") && statement.includes("catalog_media_stats");
		});
		expect(presenceSelects.length).toBe(1);
	});

	test("applies deltas after a rebuild without re-reading the summary row", async () => {
		await seedTargets();
		await createMovieFile();
		await rebuildMediaStats();
		await initializeCatalogMediaStatsCache();

		const sqlite = db.sqlite();
		const originalQuery = sqlite.query.bind(sqlite);
		const queries = stubMethod(sqlite, "query", (sql: string) => originalQuery(sql));
		try {
			await applyMediaFileSizeDelta("lib-1", 500);
		} finally {
			queries.restore();
		}

		const presenceSelects = queries.calls.filter(([sql]) => {
			const statement = String(sql).toLowerCase();

			return statement.startsWith("select") && statement.includes("catalog_media_stats");
		});
		expect(presenceSelects).toEqual([]);
		expect(await getCatalogMediaStats()).toMatchObject({ fileCount: 1, totalSize: 1_500 });
	});
});

describe("media statistics summary rebuilds", () => {
	test("recomputes the catalog after deleting a library", async () => {
		await seedTargets();
		await rebuildMediaStats();
		await createMovieFile();

		await librariesRepository.deleteWithDependents("lib-1");

		expect(await getCatalogMediaStats()).toEqual({
			fileCount: 0,
			totalSize: 0,
			movieCount: 0,
			episodeCount: 0,
			qualityCount: 0,
		});
		expect(await getLibraryMediaStats(["lib-1"])).toEqual(new Map());
	});

	test("treats an absent summary as pre-backfill state instead of drift", async () => {
		await seedTargets();
		await createMovieFile();

		expect(await findMediaStatsDrift()).toEqual({ count: 0, differences: [] });
	});

	test("reports a catalog counter that disagrees with the media files and repairs it on rebuild", async () => {
		await seedTargets();
		await rebuildMediaStats();
		await createMovieFile();
		await db.client().update(schema.catalogMediaStats).set({ fileCount: 99 });

		expect(await findMediaStatsDrift()).toEqual({ count: 1, differences: ["fileCount: summary 99, live 1"] });

		await rebuildMediaStats();

		expect(await findMediaStatsDrift()).toEqual({ count: 0, differences: [] });
		expect(await getCatalogMediaStats()).toEqual({
			fileCount: 1,
			totalSize: 1_000,
			movieCount: 1,
			episodeCount: 0,
			qualityCount: 0,
		});
	});

	test("reports a library counter that disagrees with the media files and repairs it on rebuild", async () => {
		await seedTargets();
		await rebuildMediaStats();
		await createMovieFile();
		await db.client().update(schema.libraryMediaStats).set({ totalSize: 7_500 });

		expect(await findMediaStatsDrift()).toEqual({ count: 1, differences: ["lib-1.totalSize: summary 7500, live 1000"] });

		await rebuildMediaStats();

		expect(await findMediaStatsDrift()).toEqual({ count: 0, differences: [] });
		const libraryStats = await getLibraryMediaStats(["lib-1"]);
		expect(libraryStats.get("lib-1")).toEqual({ fileCount: 1, totalSize: 1_000 });
	});

	test("rebuilds every counter from the media files", async () => {
		await seedTargets();
		await db.client().insert(schema.mediaFiles).values({
			id: "mf-direct",
			libraryId: "lib-1",
			metadataId: "meta-movie",
			movieId: "movie-1",
			fileName: "direct.mkv",
			filePath: "/media/direct.mkv",
			size: 4_000,
			qualityTag: "1080p",
		});

		await rebuildMediaStats();

		expect(await getCatalogMediaStats()).toEqual({
			fileCount: 1,
			totalSize: 4_000,
			movieCount: 1,
			episodeCount: 0,
			qualityCount: 1,
		});
	});
});
