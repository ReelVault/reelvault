import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { serverConfig } from "@/config/server/server.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { downloadDirectoryForPath, writeDownloadManifest } from "@/modules/downloads/download-storage.utils";
import { downloadsRepository } from "@/repositories/downloads/downloads.repository";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { adoptDownloads } from "./download-adoption.service";

const db = useTestDatabase();
const FILE_PATH = "/media/heat.mkv";
const PATH_KEY = "016c274e7ad88826034b3c81d705b5cd352d6341eb8e39d668a6b11ea81e5569";
const QUALITY = "720p-mobile";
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
