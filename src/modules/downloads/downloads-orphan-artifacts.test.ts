import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { downloadsRepository } from "@/repositories/downloads/downloads.repository";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../tests/helpers/wait.helper";
import { deleteDownloadFile } from "./download-files.utils";
import { downloadDirectoryForPath, writeDownloadManifest } from "./download-storage.utils";
import { downloadsService } from "./downloads.service";
import { removeOrphanArtifacts, reportOrphanArtifacts } from "./orphan-artifacts.service";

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

describe("DownloadsService.sweepOrphanArtifacts traversal matrix", () => {
	test("removes unreferenced by-path artifacts across buckets and qualities and keeps the rest", async () => {
		await insertKnownDownload({});
		await keepLegacyOrphanAdoptable();
		const absentManifest = downloadDirectoryForPath("/media/ghost-one.mkv", "720p-mobile");
		mkdirSync(absentManifest, { recursive: true });
		writeFileSync(join(absentManifest, "Ghost.part.mp4"), "partial");
		const corruptManifest = downloadDirectoryForPath("/media/ghost-two.mkv", "480p-low");
		mkdirSync(corruptManifest, { recursive: true });
		writeFileSync(join(corruptManifest, "manifest.json"), "not json");
		const emptyQuality = downloadDirectoryForPath("/media/ghost-three.mkv", "720p-mobile");
		mkdirSync(emptyQuality, { recursive: true });
		const adoptable = downloadDirectoryForPath("/media/adoptable-three.mkv", "720p-mobile");
		mkdirSync(adoptable, { recursive: true });
		await writeDownloadManifest({
			directory: adoptable,
			pathKey: PATH_KEY,
			filePath: "/media/adoptable-three.mkv",
			sourceSize: 1_000,
			sourceMtimeMs: 1_700_000_000_000,
			quality: "720p-mobile",
			fileName: "Adoptable.720p-mobile.mp4",
		});
		const missingQualityKey = join(pathOf(BY_PATH_DIRECTORY), "bb", "b".repeat(64));
		mkdirSync(missingQualityKey, { recursive: true });

		const report = await downloadsService.reportOrphanArtifacts();

		expect(report.adoptable.toSorted()).toEqual([pathOf(ORPHAN_ID), adoptable].toSorted());
		expect(report.orphans.toSorted()).toEqual([absentManifest, corruptManifest, emptyQuality].toSorted());
		expect(await downloadsService.sweepOrphanArtifacts()).toEqual({ removed: 3 });
		expect(existsSync(absentManifest)).toBe(false);
		expect(existsSync(corruptManifest)).toBe(false);
		expect(existsSync(emptyQuality)).toBe(false);
		expect(existsSync(adoptable)).toBe(true);
		expect(existsSync(missingQualityKey)).toBe(true);
	});

	test("reports nothing when no artifact directories exist", async () => {
		removeTreeSync(pathOf(KNOWN_ID));
		removeTreeSync(pathOf(ORPHAN_ID));

		expect(await downloadsService.reportOrphanArtifacts()).toEqual({ adoptable: [], orphans: [] });
		expect(await downloadsService.sweepOrphanArtifacts()).toEqual({ removed: 0 });
	});

	test("continues past a tree that cannot be removed and counts only the trees it removed", async () => {
		const blocker = pathOf("blocker-file");
		writeFileSync(blocker, "x");

		const removed = await removeOrphanArtifacts([pathOf(ORPHAN_ID), join(blocker, "tree"), pathOf(KNOWN_ID)]);

		expect(removed).toBe(2);
		expect(existsSync(pathOf(ORPHAN_ID))).toBe(false);
		expect(existsSync(pathOf(KNOWN_ID))).toBe(false);
		expect(existsSync(blocker)).toBe(true);
		removeTreeSync(blocker);
	});
});

describe("reportOrphanArtifacts read order", () => {
	test("starts the by-path listing before the download-row read answers", async () => {
		let releaseRows!: (known: Set<string>) => void;
		const rowsGate = new Promise<Set<string>>((resolve) => {
			releaseRows = resolve;
		});
		let rowsStarted = false;
		const rowsStub = stubMethod(downloadsRepository, "findExistingIds", async () => {
			rowsStarted = true;

			return await rowsGate;
		});
		let releaseListing!: () => void;
		const listingGate = new Promise<void>((resolve) => {
			releaseListing = resolve;
		});
		let listingStarted = false;
		mockModuleWithRealExports("@/modules/downloads/download-storage.utils", {
			listDownloadByPathDirectories: async () => {
				listingStarted = true;
				await listingGate;

				return [];
			},
		});
		try {
			const pending = reportOrphanArtifacts();
			await waitFor(() => rowsStarted);
			// The row read has not answered yet; the independent listing must already be in flight.
			expect(listingStarted).toBe(true);
			releaseRows(new Set());
			releaseListing();
			const report = await pending;

			expect(report.orphans.toSorted()).toEqual([pathOf(KNOWN_ID), pathOf(ORPHAN_ID)].toSorted());
		} finally {
			rowsStub.restore();
			restoreModuleMocks();
			releaseRows(new Set());
			releaseListing();
		}
	});

	test("a failing download-row read still surfaces after the by-path listing ran", async () => {
		let listingStarted = false;
		mockModuleWithRealExports("@/modules/downloads/download-storage.utils", {
			listDownloadByPathDirectories: () => {
				listingStarted = true;

				return Promise.resolve([]);
			},
		});
		const failure = new Error("downloads read failed");
		const rowsStub = stubMethod(downloadsRepository, "findExistingIds", () => Promise.reject(failure));
		try {
			await expect(reportOrphanArtifacts()).rejects.toBe(failure);
			expect(listingStarted).toBe(true);
		} finally {
			rowsStub.restore();
			restoreModuleMocks();
		}
	});
});
