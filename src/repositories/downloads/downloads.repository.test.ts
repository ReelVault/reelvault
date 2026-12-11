import { beforeEach, describe, expect, test } from "bun:test";
import type { DownloadStatus } from "@/integrations/drizzle-orm/constants/downloads.constants";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { downloadsRepository } from "./downloads.repository";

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
