import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { computeDownloadPathKey, downloadDirectoryForPath, writeDownloadManifest } from "@/modules/downloads/download-storage.utils";
import { downloadsRepository } from "@/repositories/downloads/downloads.repository";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { adoptDownloads } from "./download-adoption.service";

const db = useTestDatabase();
const FILE_PATH = "/media/heat.mkv";
const PATH_KEY = "016c274e7ad88826034b3c81d705b5cd352d6341eb8e39d668a6b11ea81e5569";
const QUALITY = "720p-mobile" as const;
const FILE_NAME = "Heat.720p-mobile.mp4";
const ARTIFACT_BYTES = "video-bytes";
const BY_PATH_ROOT = join(serverConfig.paths.downloads, "by-path");

let directory: string;

async function seedLibrary(): Promise<void> {
	const client = db.client();
	await client.insert(schema.users).values({ id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await client.insert(schema.profiles).values({ id: "profile-1", userId: "user-1", name: "Ann" });
	await client.insert(schema.libraries).values({ id: "lib-1", name: "Movies", type: "movies" });
	await client
		.insert(schema.metadata)
		.values({ id: "meta-1", stableKey: "movie-heat", title: "Heat", type: "movie", releaseDate: "1995-12-15" });
	await client.insert(schema.movies).values({ id: "movie-1", stableKey: "movie-heat", metadataId: "meta-1" });
	await client.insert(schema.mediaFiles).values({
		id: "file-1",
		libraryId: "lib-1",
		metadataId: "meta-1",
		movieId: "movie-1",
		fileName: "Heat.mkv",
		filePath: FILE_PATH,
		size: 1_000,
		duration: 3_600,
		isDefault: true,
	});
}

async function seedArtifact(): Promise<void> {
	directory = downloadDirectoryForPath(FILE_PATH, QUALITY);
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, FILE_NAME), ARTIFACT_BYTES);
	await writeDownloadManifest({
		directory,
		pathKey: PATH_KEY,
		filePath: FILE_PATH,
		sourceSize: 1_000,
		sourceMtimeMs: 1_700_000_000_000,
		quality: QUALITY,
		fileName: FILE_NAME,
		profileId: "profile-1",
	});
}

async function seedMediaFile(
	id: string,
	filePath: string,
	values: { size?: number; episodeId?: string; metadataId?: string } = {},
): Promise<void> {
	await db
		.client()
		.insert(schema.mediaFiles)
		.values({
			id,
			libraryId: "lib-1",
			metadataId: values.metadataId ?? "meta-1",
			movieId: values.episodeId ? null : "movie-1",
			episodeId: values.episodeId ?? null,
			fileName: filePath.split("/").pop() ?? id,
			filePath,
			size: values.size ?? 1_000,
			duration: 3_600,
		});
}

interface ArtifactSeed {
	manifestSize?: number;
	pathKey?: string;
	quality?: string;
	artifactBytes?: string | null;
	fileName?: string;
	directory?: string;
}

async function seedArtifactFor(filePath: string, seed: ArtifactSeed = {}): Promise<string> {
	const quality = seed.quality ?? QUALITY;
	const artifactDirectory = seed.directory ?? downloadDirectoryForPath(filePath, quality);
	mkdirSync(artifactDirectory, { recursive: true });
	const fileName = seed.fileName ?? FILE_NAME;
	if (seed.artifactBytes !== null) writeFileSync(join(artifactDirectory, fileName), seed.artifactBytes ?? ARTIFACT_BYTES);
	await writeDownloadManifest({
		directory: artifactDirectory,
		pathKey: seed.pathKey ?? computeDownloadPathKey(filePath, quality),
		filePath,
		sourceSize: seed.manifestSize ?? 1_000,
		sourceMtimeMs: 1_700_000_000_000,
		quality,
		fileName,
		profileId: "profile-1",
	});

	return artifactDirectory;
}

/** One adoptable, one already-owned and one MP4-less artifact, and nothing else on disk. */
async function seedMixedBatch(): Promise<void> {
	removeTreeSync(BY_PATH_ROOT);
	await seedArtifactFor(FILE_PATH);
	await seedMediaFile("file-conflict", "/media/conflict.mkv");
	await seedArtifactFor("/media/conflict.mkv");
	await downloadsRepository.insert({ profileId: "profile-1", mediaFileId: "file-conflict", quality: QUALITY });
	await seedMediaFile("file-nomp4", "/media/nomp4.mkv");
	await seedArtifactFor("/media/nomp4.mkv", { artifactBytes: null });
}

beforeEach(async () => {
	await seedLibrary();
	await seedArtifact();
});

afterEach(() => {
	removeTreeSync(BY_PATH_ROOT);
});

describe("adoptDownloads", () => {
	test("reports an adoptable artifact in a dry run without writing a row", async () => {
		const result = await adoptDownloads({ dryRun: true, profileId: "profile-1" });

		expect(result.dryRun).toBe(true);
		expect(result.totals).toEqual({ adopted: 1, skipped: 0, conflict: 0, failed: 0, "needs-profile": 0 });
		expect(result.items).toHaveLength(1);
		expect(result.items[0]).toMatchObject({
			status: "adopted",
			code: "downloads.adoption.adopted",
			mediaFileId: "file-1",
			pathKey: PATH_KEY,
			fileName: FILE_NAME,
		});
		expect(await downloadsRepository.findByProfile("profile-1")).toEqual([]);
		expect(await Bun.file(join(directory, FILE_NAME)).text()).toBe(ARTIFACT_BYTES);
	});

	test("reports needs-profile when no owner is supplied", async () => {
		const result = await adoptDownloads();

		expect(result.totals).toEqual({ adopted: 0, skipped: 0, conflict: 0, failed: 0, "needs-profile": 1 });
		expect(result.items[0]).toMatchObject({ status: "needs-profile", code: "downloads.adoption.needs_profile" });
		expect(await downloadsRepository.findByProfile("profile-1")).toEqual([]);
	});

	test("recreates a completed row with the recorded artifact identity when applied", async () => {
		const result = await adoptDownloads({ dryRun: false, profileId: "profile-1" });

		expect(result.items[0]).toMatchObject({ status: "adopted", code: "downloads.adoption.adopted" });
		const rows = await downloadsRepository.findByProfile("profile-1");
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			status: "completed",
			progressPercent: 100,
			sizeBytes: 11,
			quality: QUALITY,
			fileName: FILE_NAME,
			mediaFileId: "file-1",
		});
	});

	test("reports a conflict when the profile already has this source at the same quality", async () => {
		await downloadsRepository.insert({ profileId: "profile-1", mediaFileId: "file-1", quality: QUALITY });

		const result = await adoptDownloads({ dryRun: true, profileId: "profile-1" });

		expect(result.items[0]).toMatchObject({ status: "conflict", code: "downloads.adoption.conflict" });
		expect(await downloadsRepository.findByProfile("profile-1")).toHaveLength(1);
	});

	test("skips a manifest whose MP4 is gone", async () => {
		rmSync(join(directory, FILE_NAME));

		const result = await adoptDownloads({ dryRun: true, profileId: "profile-1" });

		expect(result.items[0]).toMatchObject({ status: "skipped", code: "downloads.adoption.mp4_missing" });
		expect(await downloadsRepository.findByProfile("profile-1")).toEqual([]);
	});
});

describe("adoptDownloads batch ownership", () => {
	test("reports a conflict when the owned row sits beyond the first 500 profile downloads", async () => {
		removeTreeSync(BY_PATH_ROOT);
		await seedMediaFile("file-beyond", "/media/beyond.mkv");
		await seedArtifactFor("/media/beyond.mkv");
		const client = db.client();
		const fillerMedia = Array.from({ length: 500 }, (_, index) => ({
			id: `file-fill-${index}`,
			libraryId: "lib-1",
			metadataId: "meta-1",
			movieId: "movie-1",
			fileName: `fill-${index}.mkv`,
			filePath: `/media/fill-${index}.mkv`,
			size: 1,
			duration: 1,
		}));
		const fillerDownloads = Array.from({ length: 500 }, (_, index) => ({
			id: `dl-fill-${index}`,
			profileId: "profile-1",
			mediaFileId: `file-fill-${index}`,
			quality: QUALITY,
			status: "completed" as const,
			createdAt: new Date(Date.parse("2025-01-01T00:00:00.000Z") + index * 1000),
			updatedAt: new Date(Date.parse("2025-01-01T00:00:00.000Z") + index * 1000),
		}));
		for (let index = 0; index < 500; index += 100) {
			await client.insert(schema.mediaFiles).values(fillerMedia.slice(index, index + 100));
			await client.insert(schema.downloads).values(fillerDownloads.slice(index, index + 100));
		}
		await client.insert(schema.downloads).values({
			id: "dl-beyond",
			profileId: "profile-1",
			mediaFileId: "file-beyond",
			quality: QUALITY,
			status: "completed",
			createdAt: new Date("2020-01-01T00:00:00.000Z"),
			updatedAt: new Date("2020-01-01T00:00:00.000Z"),
		});

		const dry = await adoptDownloads({ dryRun: true, profileId: "profile-1" });

		expect(dry.totals).toEqual({ adopted: 0, skipped: 0, conflict: 1, failed: 0, "needs-profile": 0 });
		expect(dry.items).toHaveLength(1);
		expect(dry.items[0]).toMatchObject({ status: "conflict", code: "downloads.adoption.conflict", mediaFileId: "file-beyond" });

		const applied = await adoptDownloads({ dryRun: false, profileId: "profile-1" });

		expect(applied.items[0]).toMatchObject({ status: "conflict", code: "downloads.adoption.conflict", mediaFileId: "file-beyond" });
		const rows = await downloadsRepository.findByProfile("profile-1", 1000);
		expect(rows).toHaveLength(501);
		expect(rows.filter((row) => row.mediaFileId === "file-beyond")).toHaveLength(1);
	});

	test("reports both artifacts for one source as adoptable in a dry run", async () => {
		removeTreeSync(BY_PATH_ROOT);
		await seedArtifactFor(FILE_PATH);
		await seedArtifactFor(FILE_PATH, {
			directory: join(serverConfig.paths.downloads, "by-path", "ff", "f".repeat(64), QUALITY),
		});

		const result = await adoptDownloads({ dryRun: true, profileId: "profile-1" });

		expect(result.totals).toEqual({ adopted: 2, skipped: 0, conflict: 0, failed: 0, "needs-profile": 0 });
		expect(result.items.map((item) => item.status).toSorted()).toEqual(["adopted", "adopted"]);
		expect(await downloadsRepository.findByProfile("profile-1")).toEqual([]);
	});

	test("adopts only one of two artifacts for the same source in an applied batch", async () => {
		removeTreeSync(BY_PATH_ROOT);
		await seedArtifactFor(FILE_PATH);
		await seedArtifactFor(FILE_PATH, {
			directory: join(serverConfig.paths.downloads, "by-path", "ff", "f".repeat(64), QUALITY),
		});

		const result = await adoptDownloads({ dryRun: false, profileId: "profile-1" });

		expect(result.totals).toEqual({ adopted: 1, skipped: 0, conflict: 1, failed: 0, "needs-profile": 0 });
		expect(result.items.map((item) => item.status).toSorted()).toEqual(["adopted", "conflict"]);
		expect(result.items.map((item) => item.mediaFileId)).toEqual(["file-1", "file-1"]);
		const rows = await downloadsRepository.findByProfile("profile-1");
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ status: "completed", progressPercent: 100, sizeBytes: 11, quality: QUALITY, fileName: FILE_NAME });
	});
});

describe("adoptDownloads mixed batches", () => {
	test("settles a mixed batch in a dry run without writing rows", async () => {
		await seedMixedBatch();

		const result = await adoptDownloads({ dryRun: true, profileId: "profile-1" });

		expect(result.totals).toEqual({ adopted: 1, skipped: 1, conflict: 1, failed: 0, "needs-profile": 0 });
		expect(result.items).toHaveLength(3);
		const byFilePath = new Map(result.items.map((item) => [item.filePath, item]));
		expect(byFilePath.get(FILE_PATH)).toMatchObject({ status: "adopted", code: "downloads.adoption.adopted", mediaFileId: "file-1" });
		expect(byFilePath.get("/media/conflict.mkv")).toMatchObject({
			status: "conflict",
			code: "downloads.adoption.conflict",
			mediaFileId: "file-conflict",
		});
		expect(byFilePath.get("/media/nomp4.mkv")).toMatchObject({ status: "skipped", code: "downloads.adoption.mp4_missing" });
		expect(await downloadsRepository.findByProfile("profile-1")).toHaveLength(1);
	});

	test("recreates only the adoptable row of a mixed batch when applied", async () => {
		await seedMixedBatch();

		const result = await adoptDownloads({ dryRun: false, profileId: "profile-1" });

		expect(result.totals).toEqual({ adopted: 1, skipped: 1, conflict: 1, failed: 0, "needs-profile": 0 });
		const rows = await downloadsRepository.findByProfile("profile-1");
		expect(rows).toHaveLength(2);
		expect(rows.filter((row) => row.mediaFileId === "file-conflict")).toHaveLength(1);
		const adopted = rows.filter((row) => row.mediaFileId === "file-1");
		expect(adopted).toHaveLength(1);
		expect(adopted[0]).toMatchObject({
			status: "completed",
			progressPercent: 100,
			sizeBytes: 11,
			quality: QUALITY,
			fileName: FILE_NAME,
			mediaFileId: "file-1",
		});
	});

	test("skips artifacts whose source is missing or no longer matches the manifest", async () => {
		removeTreeSync(BY_PATH_ROOT);
		await seedArtifactFor(FILE_PATH, { manifestSize: 999 });
		await seedMediaFile("file-changedkey", "/media/changedkey.mkv");
		await seedArtifactFor("/media/changedkey.mkv", { pathKey: "0".repeat(64) });
		await seedArtifactFor("/media/ghost.mkv");

		const result = await adoptDownloads({ dryRun: true, profileId: "profile-1" });

		expect(result.totals).toEqual({ adopted: 0, skipped: 3, conflict: 0, failed: 0, "needs-profile": 0 });
		const byFilePath = new Map(result.items.map((item) => [item.filePath, item]));
		expect(byFilePath.get(FILE_PATH)).toMatchObject({ status: "skipped", code: "downloads.adoption.source_changed" });
		expect(byFilePath.get("/media/changedkey.mkv")).toMatchObject({ status: "skipped", code: "downloads.adoption.source_changed" });
		expect(byFilePath.get("/media/ghost.mkv")).toMatchObject({ status: "skipped", code: "downloads.adoption.source_missing" });
		expect(byFilePath.get("/media/ghost.mkv")?.mediaFileId).toBeUndefined();
	});

	test("skips artifacts with an unreadable manifest or an unknown quality", async () => {
		removeTreeSync(BY_PATH_ROOT);
		const invalidDirectory = downloadDirectoryForPath("/media/invalid.mkv", QUALITY);
		mkdirSync(invalidDirectory, { recursive: true });
		writeFileSync(join(invalidDirectory, "manifest.json"), "not json");
		await seedMediaFile("file-badq", "/media/badq.mkv");
		await seedArtifactFor("/media/badq.mkv", { quality: "bogus" });

		const result = await adoptDownloads({ dryRun: true, profileId: "profile-1" });

		expect(result.totals).toEqual({ adopted: 0, skipped: 2, conflict: 0, failed: 0, "needs-profile": 0 });
		const byFilePath = new Map(result.items.map((item) => [item.filePath, item]));
		expect(result.items.map((item) => item.code).toSorted()).toEqual([
			"downloads.adoption.invalid_manifest",
			"downloads.adoption.quality_unknown",
		]);
		expect(byFilePath.get("/media/badq.mkv")).toMatchObject({ status: "skipped", code: "downloads.adoption.quality_unknown" });
	});
});

describe("adoptDownloads owner and source identity", () => {
	test("reports failed when the owner profile does not exist", async () => {
		const result = await adoptDownloads({ dryRun: false, profileId: "profile-missing" });

		expect(result.totals).toEqual({ adopted: 0, skipped: 0, conflict: 0, failed: 1, "needs-profile": 0 });
		expect(result.items[0]).toMatchObject({ status: "failed", code: "downloads.adoption.failed", mediaFileId: "file-1" });
		expect(await downloadsRepository.findByProfile("profile-missing")).toEqual([]);
		expect(await downloadsRepository.findByProfile("profile-1")).toEqual([]);
	});

	test("adopts an artifact whose owned row is a different quality", async () => {
		await downloadsRepository.insert({ profileId: "profile-1", mediaFileId: "file-1", quality: "480p-low" });

		const result = await adoptDownloads({ dryRun: true, profileId: "profile-1" });

		expect(result.items[0]).toMatchObject({ status: "adopted", code: "downloads.adoption.adopted", mediaFileId: "file-1" });
	});

	test("adopts the first episode row of a multi-episode source", async () => {
		removeTreeSync(BY_PATH_ROOT);
		const client = db.client();
		await client
			.insert(schema.metadata)
			.values({ id: "meta-tv", stableKey: "show-heat", title: "Show Heat", type: "tv_show", releaseDate: "2020-01-01" });
		await client.insert(schema.seasons).values({ id: "season-1", stableKey: "season-heat-1", metadataId: "meta-tv", seasonNumber: 1 });
		await client
			.insert(schema.episodes)
			.values({ id: "ep-1", stableKey: "ep-heat-1", seasonId: "season-1", episodeNumber: 1, title: "One" });
		await client
			.insert(schema.episodes)
			.values({ id: "ep-2", stableKey: "ep-heat-2", seasonId: "season-1", episodeNumber: 2, title: "Two" });
		await seedMediaFile("file-ep1", "/media/multi.mkv", { episodeId: "ep-1", metadataId: "meta-tv", size: 2000 });
		await seedMediaFile("file-ep2", "/media/multi.mkv", { episodeId: "ep-2", metadataId: "meta-tv", size: 3000 });
		await seedArtifactFor("/media/multi.mkv", { manifestSize: 2000 });

		const result = await adoptDownloads({ dryRun: true, profileId: "profile-1" });

		expect(result.totals).toEqual({ adopted: 1, skipped: 0, conflict: 0, failed: 0, "needs-profile": 0 });
		expect(result.items[0]).toMatchObject({ status: "adopted", code: "downloads.adoption.adopted", mediaFileId: "file-ep1" });
	});
});
