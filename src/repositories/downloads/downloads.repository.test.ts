import { beforeEach, describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import type { DownloadStatus } from "@/integrations/drizzle-orm/constants/downloads.constants";
import { schema } from "@/integrations/drizzle-orm/database.schema";

import { insertMovieMediaFile, insertSeriesEpisode } from "../../../tests/helpers/media.fixture";
import { explainQueryPlan } from "../../../tests/helpers/query-plan.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { downloadsRepository, profileStorageQuery } from "./downloads.repository";

const db = useTestDatabase();
let mediaFileId = "";

beforeEach(async () => {
	const client = db.client();
	await client.insert(schema.users).values({ id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await client.insert(schema.profiles).values({ id: "profile-1", userId: "user-1", name: "Ann" });
	mediaFileId = await insertMovieMediaFile(client, "/media/movie.mkv");
});

async function insertDownload(id: string, status: DownloadStatus, createdAt = new Date(), fileId: string = mediaFileId): Promise<void> {
	await db.client().insert(schema.downloads).values({ id, profileId: "profile-1", mediaFileId: fileId, status, createdAt });
}

/** A second media file, so two waiting/running rows never share one file (the active unique indexes forbid it). */
async function insertSecondMediaFile(): Promise<string> {
	return await insertMovieMediaFile(db.client(), "/media/movie-2.mkv", "movie-2");
}

async function insertPageDownload(id: string, profileId: string, fileId: string, status: DownloadStatus, fileName: string): Promise<void> {
	await db.client().insert(schema.downloads).values({ id, profileId, mediaFileId: fileId, status, fileName });
}

/**
 * profile-1 has four downloads: a completed and a pending movie (titles "movie-1" and "beta-movie") and a
 * completed and a failed episode of "Show" whose episode title is "Pilot"; profile-2 has one completed
 * download of the beta movie file.
 */
async function seedProfilePageDownloads(): Promise<void> {
	const client = db.client();
	await client.insert(schema.profiles).values({ id: "profile-2", userId: "user-1", name: "Bob" });
	const betaMediaFileId = await insertMovieMediaFile(client, "/media/beta.mkv", "beta-movie");
	const { episodeId } = await insertSeriesEpisode(client, null);
	const [seriesMediaFile] = await client
		.select({ id: schema.mediaFiles.id })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.episodeId, episodeId));
	if (!seriesMediaFile) throw new Error("Expected the series fixture to create a media file");

	await insertPageDownload("dl-movie-completed", "profile-1", mediaFileId, "completed", "Alpha Download.mp4");
	await insertPageDownload("dl-movie-pending", "profile-1", betaMediaFileId, "pending", "Beta Download.mp4");
	await insertPageDownload("dl-series-completed", "profile-1", seriesMediaFile.id, "completed", "Episode File.mp4");
	await insertPageDownload("dl-series-failed", "profile-1", seriesMediaFile.id, "failed", "Show Failed.mp4");
	await insertPageDownload("dl-other-profile", "profile-2", betaMediaFileId, "completed", "Alpha Other.mp4");
}

describe("downloadsRepository terminal transitions", () => {
	test("completes only a processing download", async () => {
		await insertDownload("dl-processing", "processing");
		await insertDownload("dl-cancelled", "cancelled");

		expect(await downloadsRepository.completeProcessing("dl-processing", 11)).toBe(true);
		expect(await downloadsRepository.completeProcessing("dl-cancelled", 11)).toBe(false);

		expect(await downloadsRepository.findById("dl-processing")).toMatchObject({
			status: "completed",
			progressPercent: 100,
			sizeBytes: 11,
		});
		expect(await downloadsRepository.findById("dl-cancelled")).toMatchObject({ status: "cancelled", sizeBytes: null });
	});

	test("fails only a pending or processing download", async () => {
		await insertDownload("dl-pending", "pending");
		await insertDownload("dl-processing", "processing", new Date(), await insertSecondMediaFile());
		await insertDownload("dl-completed", "completed");
		await insertDownload("dl-cancelled", "cancelled");

		expect(await downloadsRepository.failIfActive("dl-pending", "download.ffmpeg_failed")).toBe(true);
		expect(await downloadsRepository.failIfActive("dl-processing", "download.ffmpeg_failed")).toBe(true);
		expect(await downloadsRepository.failIfActive("dl-completed", "download.ffmpeg_failed")).toBe(false);
		expect(await downloadsRepository.failIfActive("dl-cancelled", "download.ffmpeg_failed")).toBe(false);

		expect(await downloadsRepository.findById("dl-pending")).toMatchObject({
			status: "failed",
			errorText: "download.ffmpeg_failed",
		});
		expect(await downloadsRepository.findById("dl-processing")).toMatchObject({
			status: "failed",
			errorText: "download.ffmpeg_failed",
		});
		expect(await downloadsRepository.findById("dl-completed")).toMatchObject({ status: "completed", errorText: null });
		expect(await downloadsRepository.findById("dl-cancelled")).toMatchObject({ status: "cancelled", errorText: null });
	});

	test("cancels any row that has not completed, including one already cancelled", async () => {
		await insertDownload("dl-pending", "pending");
		await insertDownload("dl-cancelled", "cancelled");
		await insertDownload("dl-completed", "completed");

		expect(await downloadsRepository.cancelIfNotCompleted("dl-pending")).toMatchObject({ id: "dl-pending", status: "cancelled" });
		expect(await downloadsRepository.cancelIfNotCompleted("dl-cancelled")).toMatchObject({ id: "dl-cancelled", status: "cancelled" });
		expect(await downloadsRepository.cancelIfNotCompleted("dl-completed")).toBeNull();

		expect(await downloadsRepository.findById("dl-pending")).toMatchObject({ status: "cancelled" });
		expect(await downloadsRepository.findById("dl-completed")).toMatchObject({ status: "completed" });
	});

	test("requeues a pending download as well as a processing one", async () => {
		await insertDownload("dl-pending", "pending");
		await insertDownload("dl-processing", "processing", new Date(), await insertSecondMediaFile());
		await insertDownload("dl-cancelled", "cancelled");

		expect(await downloadsRepository.requeueIfActive("dl-pending")).toBe(true);
		expect(await downloadsRepository.requeueIfActive("dl-processing")).toBe(true);
		expect(await downloadsRepository.requeueIfActive("dl-cancelled")).toBe(false);

		expect(await downloadsRepository.findById("dl-pending")).toMatchObject({ status: "pending", errorText: null });
		expect(await downloadsRepository.findById("dl-processing")).toMatchObject({ status: "pending", errorText: null });
		expect(await downloadsRepository.findById("dl-cancelled")).toMatchObject({ status: "cancelled" });
	});
});

describe("downloadsRepository profile page ordering", () => {
	const CREATED_AT = new Date("2026-11-01T20:00:00.000Z");

	async function seedTiedDownloads(): Promise<void> {
		for (const id of ["dl-a", "dl-b", "dl-c"]) await insertDownload(id, "completed", CREATED_AT);
	}

	test("a descending page orders equal timestamps by descending id", async () => {
		await seedTiedDownloads();

		const page = await downloadsRepository.findProfilePage({ profileId: "profile-1", limit: 10, offset: 0 });

		expect(page.data.map((row) => row.id)).toEqual(["dl-c", "dl-b", "dl-a"]);
	});

	test("an ascending page orders equal timestamps by ascending id", async () => {
		await seedTiedDownloads();

		const page = await downloadsRepository.findProfilePage({
			profileId: "profile-1",
			limit: 10,
			offset: 0,
			sortOrder: "asc",
		});

		expect(page.data.map((row) => row.id)).toEqual(["dl-a", "dl-b", "dl-c"]);
	});
});

describe("downloadsRepository profile page counts", () => {
	test("counts every download of the profile when no filter applies", async () => {
		await seedProfilePageDownloads();

		const page = await downloadsRepository.findProfilePage({ profileId: "profile-1", limit: 10, offset: 0 });

		expect(page.total).toBe(4);
	});

	test("counts only movies when the type filter is movie", async () => {
		await seedProfilePageDownloads();

		const page = await downloadsRepository.findProfilePage({ profileId: "profile-1", limit: 10, offset: 0, type: "movie" });

		expect(page.total).toBe(2);
	});

	test("counts only series when the type filter is series", async () => {
		await seedProfilePageDownloads();

		const page = await downloadsRepository.findProfilePage({ profileId: "profile-1", limit: 10, offset: 0, type: "series" });

		expect(page.total).toBe(2);
	});

	test("counts only the other profile's downloads for that profile", async () => {
		await seedProfilePageDownloads();

		const page = await downloadsRepository.findProfilePage({ profileId: "profile-2", limit: 10, offset: 0 });

		expect(page.total).toBe(1);
	});

	test("counts only completed downloads of the profile when the status filter is completed", async () => {
		await seedProfilePageDownloads();

		const page = await downloadsRepository.findProfilePage({ profileId: "profile-1", limit: 10, offset: 0, status: "completed" });

		expect(page.total).toBe(2);
	});

	test("counts only failed downloads of the profile when the status filter is failed", async () => {
		await seedProfilePageDownloads();

		const page = await downloadsRepository.findProfilePage({ profileId: "profile-1", limit: 10, offset: 0, status: "failed" });

		expect(page.total).toBe(1);
	});

	test("counts every download of the profile for a blank search term", async () => {
		await seedProfilePageDownloads();

		const page = await downloadsRepository.findProfilePage({ profileId: "profile-1", limit: 10, offset: 0, q: "   " });

		expect(page.total).toBe(4);
	});
});

describe("downloadsRepository profile page search counts", () => {
	test("counts downloads whose metadata title matches the search term", async () => {
		await seedProfilePageDownloads();

		const page = await downloadsRepository.findProfilePage({ profileId: "profile-1", limit: 10, offset: 0, q: "beta-movie" });

		expect(page.total).toBe(1);
	});

	test("counts downloads whose episode title matches the search term", async () => {
		await seedProfilePageDownloads();

		const page = await downloadsRepository.findProfilePage({ profileId: "profile-1", limit: 10, offset: 0, q: "Pilot" });

		expect(page.total).toBe(2);
	});

	test("counts downloads whose file name matches the search term", async () => {
		await seedProfilePageDownloads();

		const page = await downloadsRepository.findProfilePage({ profileId: "profile-1", limit: 10, offset: 0, q: "Beta Download" });

		expect(page.total).toBe(1);
	});

	test("counts downloads whose id matches the search term", async () => {
		await seedProfilePageDownloads();

		const page = await downloadsRepository.findProfilePage({ profileId: "profile-1", limit: 10, offset: 0, q: "dl-series-failed" });

		expect(page.total).toBe(1);
	});

	test("counts a movie download matching both the type filter and the search term", async () => {
		await seedProfilePageDownloads();

		const page = await downloadsRepository.findProfilePage({
			profileId: "profile-1",
			limit: 10,
			offset: 0,
			type: "movie",
			q: "beta-movie",
		});

		expect(page.total).toBe(1);
	});

	test("counts no downloads when the type filter and search term disagree", async () => {
		await seedProfilePageDownloads();

		const page = await downloadsRepository.findProfilePage({
			profileId: "profile-1",
			limit: 10,
			offset: 0,
			type: "series",
			q: "beta-movie",
		});

		expect(page.total).toBe(0);
	});

	test("counts no downloads for a search term nothing matches", async () => {
		await seedProfilePageDownloads();

		const page = await downloadsRepository.findProfilePage({ profileId: "profile-1", limit: 10, offset: 0, q: "no-such-title" });

		expect(page.total).toBe(0);
	});
});

describe("downloadsRepository profile page rating ceiling", () => {
	/** One G and one R movie download for profile-1. */
	async function seedRatedDownloads(): Promise<void> {
		const client = db.client();
		const gFileId = await insertMovieMediaFile(client, "/media/g.mkv", "movie-g");
		const rFileId = await insertMovieMediaFile(client, "/media/r.mkv", "movie-r");
		await client.update(schema.metadata).set({ contentRating: "G", title: "Allowed G" }).where(eq(schema.metadata.id, "movie-g"));
		await client.update(schema.metadata).set({ contentRating: "R", title: "Restricted R" }).where(eq(schema.metadata.id, "movie-r"));
		await insertPageDownload("dl-g", "profile-1", gFileId, "completed", "allowed.mp4");
		await insertPageDownload("dl-r", "profile-1", rFileId, "completed", "restricted.mp4");
	}

	test("pages and counts only downloads whose title passes the ceiling", async () => {
		await seedRatedDownloads();
		const contentRatingPolicy = { allowedRatings: ["G"], includeUnrated: false };

		const page = await downloadsRepository.findProfilePage({ profileId: "profile-1", limit: 10, offset: 0, contentRatingPolicy });
		const searched = await downloadsRepository.findProfilePage({
			profileId: "profile-1",
			limit: 10,
			offset: 0,
			q: "Restricted",
			contentRatingPolicy,
		});
		const sorted = await downloadsRepository.findProfilePage({
			profileId: "profile-1",
			limit: 10,
			offset: 0,
			sortBy: "title",
			sortOrder: "desc",
			contentRatingPolicy,
		});

		expect(page.total).toBe(1);
		expect(page.data.map((row) => row.id)).toEqual(["dl-g"]);
		expect(searched.total).toBe(0);
		expect(searched.data).toEqual([]);
		expect(sorted.data.map((row) => row.id)).toEqual(["dl-g"]);
	});

	test("keeps an unrated download only when the ceiling includes unrated titles", async () => {
		await seedRatedDownloads();
		const unratedFileId = await insertMovieMediaFile(db.client(), "/media/unrated.mkv", "movie-unrated");
		await insertPageDownload("dl-unrated", "profile-1", unratedFileId, "completed", "unrated.mp4");

		const excludingUnrated = await downloadsRepository.findProfilePage({
			profileId: "profile-1",
			limit: 10,
			offset: 0,
			contentRatingPolicy: { allowedRatings: ["G"], includeUnrated: false },
		});
		const includingUnrated = await downloadsRepository.findProfilePage({
			profileId: "profile-1",
			limit: 10,
			offset: 0,
			contentRatingPolicy: { allowedRatings: ["G"], includeUnrated: true },
		});

		expect(excludingUnrated.total).toBe(1);
		expect(includingUnrated.total).toBe(2);
		expect(includingUnrated.data.map((row) => row.id).toSorted()).toEqual(["dl-g", "dl-unrated"]);
	});
});

describe("downloadsRepository processing claim", () => {
	/**
	 * Mutation caught: the slot comparison `<` weakened to `<=` claims a third row
	 * at the cap; a dropped `pending`/profile filter in the guard changes the
	 * count the claim sees.
	 */
	test("starts a pending download only while its profile has a free running slot", async () => {
		await insertDownload("dl-running", "processing", new Date(), await insertSecondMediaFile());
		await insertDownload("dl-pending", "pending");

		expect(await downloadsRepository.claimForProcessing("dl-pending", "profile-1", 2)).toBe(true);
		expect(await downloadsRepository.findById("dl-pending")).toMatchObject({ status: "processing" });

		const thirdFileId = await insertMovieMediaFile(db.client(), "/media/movie-3.mkv", "movie-3");
		await insertDownload("dl-waiting", "pending", new Date(), thirdFileId);

		// Two rows now run for profile-1: at the same cap the third stays waiting.
		expect(await downloadsRepository.claimForProcessing("dl-waiting", "profile-1", 2)).toBe(false);
		expect(await downloadsRepository.findById("dl-waiting")).toMatchObject({ status: "pending" });
	});

	/** Mutation caught: dropping the profile filter counts another profile's running row and refuses the claim. */
	test("counts only the target profile's running downloads", async () => {
		await db.client().insert(schema.profiles).values({ id: "profile-2", userId: "user-1", name: "Bob" });
		await db
			.client()
			.insert(schema.downloads)
			.values({
				id: "dl-other-profile",
				profileId: "profile-2",
				mediaFileId: await insertSecondMediaFile(),
				status: "processing",
			});
		await insertDownload("dl-pending", "pending");

		expect(await downloadsRepository.claimForProcessing("dl-pending", "profile-1", 1)).toBe(true);
	});
});

describe("downloads quota sum plan", () => {
	/**
	 * Pins the covering index under `storageUsedByProfile` (the quota SUM of the
	 * insert lock) through its own query builder. Mutation: reverting
	 * `downloads_profile_status_idx` to `(profile_id, status)` makes the SUM read
	 * `size_bytes` from the table, so the plan loses COVERING and this test fails.
	 * The covering plan holds only for the no-exclude path: `excludeDownloadId`
	 * filters on `id`, a column the index does not carry.
	 */
	test("sums profile storage from the covering index, not the table", () => {
		const query = profileStorageQuery(db.client(), "profile-1").toSQL();

		expect(explainQueryPlan(db.sqlite(), query.sql, query.params)).toContain("USING COVERING INDEX downloads_profile_status_idx");
	});
});
