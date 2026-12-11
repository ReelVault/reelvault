import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { serverConfig } from "@/config/server/server.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { deleteDownloadFile } from "./download-files.utils";
import { downloadDirectoryForPath, writeDownloadManifest } from "./download-storage.utils";
import { downloadsService } from "./downloads.service";

const db = useTestDatabase();
const KNOWN_ID = "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b";
const ORPHAN_ID = "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2c";
const FOREIGN_DIRECTORY = "not-a-download";
const BY_PATH_DIRECTORY = "by-path";
const CREATED = [KNOWN_ID, ORPHAN_ID, FOREIGN_DIRECTORY, BY_PATH_DIRECTORY];
const SOURCE_PATH = "/media/heat.mkv";
const PATH_KEY = "016c274e7ad88826034b3c81d705b5cd352d6341eb8e39d668a6b11ea81e5569";

function pathOf(name: string): string {
	return join(serverConfig.paths.downloads, name);
}

/** One profile owning one media file, which the known download belongs to. */
async function seedDownloadOwner(): Promise<void> {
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
		filePath: "/media/heat.mkv",
		size: 1_000,
		duration: 3_600,
		isDefault: true,
	});
}

/** The known download row, with the fields a given scenario needs. */
async function insertKnownDownload(values: { status?: "pending" | "completed" | "failed"; fileName?: string }): Promise<void> {
	await db
		.client()
		.insert(schema.downloads)
		.values({
			id: KNOWN_ID,
			profileId: "profile-1",
			mediaFileId: "file-1",
			quality: "720p-mobile",
			...values,
		});
}

/** A manifest keeps the legacy orphan directory adoptable, so a test's counts are about the by-path tree alone. */
async function keepLegacyOrphanAdoptable(): Promise<void> {
	await writeDownloadManifest({
		directory: pathOf(ORPHAN_ID),
		pathKey: PATH_KEY,
		filePath: SOURCE_PATH,
		sourceSize: 1_000,
		sourceMtimeMs: 1_700_000_000_000,
		quality: "720p-mobile",
		fileName: "Heat.720p-mobile.mp4",
	});
}

beforeEach(async () => {
	for (const name of CREATED) mkdirSync(pathOf(name), { recursive: true });
	await seedDownloadOwner();
});

afterEach(() => {
	for (const name of CREATED) removeTreeSync(pathOf(name));
});

describe("DownloadsService.sweepOrphanArtifacts", () => {
	test("removes the directories of deleted downloads and keeps the rest", async () => {
		await db.client().insert(schema.downloads).values({ id: KNOWN_ID, profileId: "profile-1", mediaFileId: "file-1" });

		const result = await downloadsService.sweepOrphanArtifacts();

		expect(result).toEqual({ removed: 1 });
		expect(existsSync(pathOf(KNOWN_ID))).toBe(true);
		expect(existsSync(pathOf(ORPHAN_ID))).toBe(false);
		expect(existsSync(pathOf(FOREIGN_DIRECTORY))).toBe(true);
	});

	test("reports manifest-bearing directories as adoptable and leaves them on disk", async () => {
		await db.client().insert(schema.downloads).values({ id: KNOWN_ID, profileId: "profile-1", mediaFileId: "file-1" });
		await writeDownloadManifest({
			directory: pathOf(ORPHAN_ID),
			pathKey: PATH_KEY,
			filePath: SOURCE_PATH,
			sourceSize: 1_000,
			sourceMtimeMs: 1_700_000_000_000,
			quality: "720p-mobile",
			fileName: "Heat.720p-mobile.mp4",
		});
		const byPath = downloadDirectoryForPath(SOURCE_PATH, "720p-mobile");
		mkdirSync(byPath, { recursive: true });
		await writeDownloadManifest({
			directory: byPath,
			pathKey: PATH_KEY,
			filePath: SOURCE_PATH,
			sourceSize: 1_000,
			sourceMtimeMs: 1_700_000_000_000,
			quality: "720p-mobile",
			fileName: "Heat.720p-mobile.mp4",
		});

		const report = await downloadsService.reportOrphanArtifacts();

		expect(report).toEqual({ adoptable: [pathOf(ORPHAN_ID), byPath], orphans: [] });
		expect(await downloadsService.sweepOrphanArtifacts()).toEqual({ removed: 0 });
		expect(existsSync(pathOf(ORPHAN_ID))).toBe(true);
		expect(existsSync(byPath)).toBe(true);
	});

	test("still removes a legacy directory whose manifest cannot be parsed", async () => {
		await db.client().insert(schema.downloads).values({ id: KNOWN_ID, profileId: "profile-1", mediaFileId: "file-1" });
		writeFileSync(join(pathOf(ORPHAN_ID), "manifest.json"), "not json");

		const report = await downloadsService.reportOrphanArtifacts();

		expect(report.orphans).toEqual([pathOf(ORPHAN_ID)]);
		expect(await downloadsService.sweepOrphanArtifacts()).toEqual({ removed: 1 });
		expect(existsSync(pathOf(ORPHAN_ID))).toBe(false);
	});
});

describe("DownloadsService.sweepOrphanArtifacts by-path artifacts", () => {
	test("sweeps a by-path partial that no download row references, even without a manifest", async () => {
		await insertKnownDownload({});
		await keepLegacyOrphanAdoptable();
		const orphanDirectory = downloadDirectoryForPath("/media/ghost.mkv", "720p-mobile");
		mkdirSync(orphanDirectory, { recursive: true });
		writeFileSync(join(orphanDirectory, `Ghost.720p-mobile.mp4.${ORPHAN_ID}.part.mp4`), "partial");

		const report = await downloadsService.reportOrphanArtifacts();

		expect(report).toEqual({ adoptable: [pathOf(ORPHAN_ID)], orphans: [orphanDirectory] });
		expect(await downloadsService.sweepOrphanArtifacts()).toEqual({ removed: 1 });
		expect(existsSync(orphanDirectory)).toBe(false);
		expect(existsSync(dirname(orphanDirectory))).toBe(false);
		expect(existsSync(dirname(dirname(orphanDirectory)))).toBe(false);
		expect(existsSync(pathOf(BY_PATH_DIRECTORY))).toBe(true);
	});

	test("keeps the by-path artifact a completed download serves", async () => {
		await insertKnownDownload({ status: "completed", fileName: "Heat.720p-mobile.mp4" });
		await keepLegacyOrphanAdoptable();
		const directory = downloadDirectoryForPath(SOURCE_PATH, "720p-mobile");
		mkdirSync(directory, { recursive: true });
		writeFileSync(join(directory, "Heat.720p-mobile.mp4"), "finished-video");

		const report = await downloadsService.reportOrphanArtifacts();

		expect(report).toEqual({ adoptable: [pathOf(ORPHAN_ID)], orphans: [] });
		expect(await downloadsService.sweepOrphanArtifacts()).toEqual({ removed: 0 });
		expect(readFileSync(join(directory, "Heat.720p-mobile.mp4"), "utf8")).toBe("finished-video");
	});

	test("keeps the by-path partial of a download that is still waiting", async () => {
		await insertKnownDownload({});
		await keepLegacyOrphanAdoptable();
		const directory = downloadDirectoryForPath(SOURCE_PATH, "720p-mobile");
		mkdirSync(directory, { recursive: true });
		writeFileSync(join(directory, `Heat.720p-mobile.mp4.${KNOWN_ID}.part.mp4`), "partial");

		expect(await downloadsService.sweepOrphanArtifacts()).toEqual({ removed: 0 });
		expect(readFileSync(join(directory, `Heat.720p-mobile.mp4.${KNOWN_ID}.part.mp4`), "utf8")).toBe("partial");
	});

	test("sweeps the by-path partial of a failed download, which no row serves any more", async () => {
		await insertKnownDownload({ status: "failed", fileName: "Heat.720p-mobile.mp4" });
		await keepLegacyOrphanAdoptable();
		const directory = downloadDirectoryForPath(SOURCE_PATH, "720p-mobile");
		mkdirSync(directory, { recursive: true });
		writeFileSync(join(directory, `Heat.720p-mobile.mp4.${KNOWN_ID}.part.mp4`), "partial");

		expect(await downloadsService.reportOrphanArtifacts()).toEqual({
			adoptable: [pathOf(ORPHAN_ID)],
			orphans: [directory],
		});
		expect(await downloadsService.sweepOrphanArtifacts()).toEqual({ removed: 1 });
		expect(existsSync(directory)).toBe(false);
	});

	test("leaves a by-path directory whose naming no download artifact matches", async () => {
		await insertKnownDownload({});
		await keepLegacyOrphanAdoptable();
		const mismatched = join(pathOf(BY_PATH_DIRECTORY), "ab", PATH_KEY, "720p-mobile");
		mkdirSync(mismatched, { recursive: true });
		writeFileSync(join(mismatched, "Ghost.720p-mobile.mp4"), "partial");

		expect(await downloadsService.sweepOrphanArtifacts()).toEqual({ removed: 0 });
		expect(readFileSync(join(mismatched, "Ghost.720p-mobile.mp4"), "utf8")).toBe("partial");
	});

	test("prunes the empty by-path directories behind a deleted download file", async () => {
		await insertKnownDownload({ status: "completed", fileName: "Heat.720p-mobile.mp4" });
		const directory = downloadDirectoryForPath(SOURCE_PATH, "720p-mobile");
		mkdirSync(directory, { recursive: true });
		writeFileSync(join(directory, "Heat.720p-mobile.mp4"), "finished-video");

		await deleteDownloadFile({ id: KNOWN_ID, mediaFileId: "file-1", quality: "720p-mobile", fileName: "Heat.720p-mobile.mp4" });

		expect(existsSync(join(directory, "Heat.720p-mobile.mp4"))).toBe(false);
		expect(existsSync(directory)).toBe(false);
		expect(existsSync(dirname(directory))).toBe(false);
		expect(existsSync(dirname(dirname(directory)))).toBe(false);
		expect(existsSync(pathOf(BY_PATH_DIRECTORY))).toBe(true);
	});
});
