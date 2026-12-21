import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { CancellationError } from "@/utils/async/cancellation.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { removeTree, type ScannedFileEntry } from "@/utils/filesystem/directory.utils";
import { getFileStats } from "@/utils/filesystem/file.utils";

import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { fileScannerService, type ScanWithStatsResult } from "./disk/file.scanner";
import { removalGuard } from "./disk/removal.guard";
import { staleArtifactCleaner } from "./processing/stale-artifact.cleaner";
import { ScannerService, scannerService } from "./scanner.service";

const db = useTestDatabase();
const stubs: Array<{ restore(): void }> = [];

type TestClient = ReturnType<typeof db.client>;

interface IngestedStats {
	size: number;
	sourceMtimeMs: number;
}

interface Show {
	libraryId: string;
	metadataId: string;
	seasonId: string;
}

let workDir = "";
let libraryRoot = "";

beforeEach(async () => {
	workDir = await mkdtemp(join(tmpdir(), "reelvault-scanner-"));
	libraryRoot = join(workDir, "library");
	await mkdir(libraryRoot);
	// External plugin handlers are the boundary: the removal path emits into them.
	stubs.push(stubMethod(pluginEventBus, "emit", () => Promise.resolve()));
});

afterEach(async () => {
	for (const stub of stubs.splice(0)) stub.restore();
	await removeTree(workDir);
});

function first<T>(rows: T[]): T {
	const row = rows[0];
	if (!row) throw new Error("Expected the insert to return a row");

	return row;
}

async function writeVideo(name: string): Promise<string> {
	const filePath = join(libraryRoot, name);
	await writeFile(filePath, "video");

	return filePath;
}

/** The size and mtime a row holds once its file was ingested, as the scanner stats them. */
async function ingestedStats(filePath: string): Promise<IngestedStats> {
	const fileStat = await stat(filePath);

	return { size: fileStat.size, sourceMtimeMs: Math.floor(fileStat.mtimeMs) };
}

async function insertRow(client: TestClient, filePath: string, metadataId: string, stats?: IngestedStats): Promise<string> {
	const mediaFileId = await insertMovieMediaFile(client, filePath, metadataId);
	if (stats) await client.update(schema.mediaFiles).set(stats).where(eq(schema.mediaFiles.id, mediaFileId));

	return mediaFileId;
}

async function libraryIdOf(client: TestClient, mediaFileId: string): Promise<string> {
	const [row] = await client
		.select({ libraryId: schema.mediaFiles.libraryId })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.id, mediaFileId));
	if (!row) throw new Error(`Media file ${mediaFileId} was not inserted`);

	return row.libraryId;
}

async function remainingMediaIds(client: TestClient, libraryId: string): Promise<string[]> {
	const rows = await client.select({ id: schema.mediaFiles.id }).from(schema.mediaFiles).where(eq(schema.mediaFiles.libraryId, libraryId));

	return rows.map((row) => row.id).toSorted();
}

async function seedShow(client: TestClient): Promise<Show> {
	const library = first(
		await client.insert(schema.libraries).values({ name: "Shows", type: "tv_shows" }).returning({ id: schema.libraries.id }),
	);
	const metadata = first(
		await client
			.insert(schema.metadata)
			.values({ id: "show-1", stableKey: "show-1", title: "Show", type: "tv_show", releaseDate: "2020-01-01" })
			.returning({ id: schema.metadata.id }),
	);
	const season = first(
		await client
			.insert(schema.seasons)
			.values({ stableKey: "show-1-s1", metadataId: metadata.id, seasonNumber: 1 })
			.returning({ id: schema.seasons.id }),
	);

	return { libraryId: library.id, metadataId: metadata.id, seasonId: season.id };
}

async function insertEpisodeFile(client: TestClient, show: Show, filePath: string, episodeNumber: number): Promise<void> {
	const episode = first(
		await client
			.insert(schema.episodes)
			.values({ stableKey: `show-1-s1e${episodeNumber}`, seasonId: show.seasonId, episodeNumber })
			.returning({ id: schema.episodes.id }),
	);
	await client.insert(schema.mediaFiles).values({
		libraryId: show.libraryId,
		metadataId: show.metadataId,
		episodeId: episode.id,
		filePath,
		fileName: basename(filePath),
	});
}

interface ScanCounters {
	stats: string[];
	pageScans: number;
	fullWalks: number;
	pathQueries: number;
	optimizations: number;
}

function emptyCounters(): ScanCounters {
	return { stats: [], pageScans: 0, fullWalks: 0, pathQueries: 0, optimizations: 0 };
}

/** Real database and disk, with the expensive boundaries counted at the seams. */
function countingScanner(counters: ScanCounters): ScannerService {
	return new ScannerService({
		findStatsPage: async (libraryId, cursor, limit) => {
			counters.pageScans++;

			return await mediaRepository.findStatsByLibraryIdPage(libraryId, cursor, limit);
		},
		findStatsPathPage: async (query) => {
			counters.pageScans++;

			return await mediaRepository.findStatsByLibraryIdPathPage(query);
		},
		findStatsByPaths: async (libraryId, filePaths) => {
			counters.pathQueries++;

			return await mediaRepository.findByLibraryAndPaths({ libraryId, filePaths });
		},
		statChangedPath: async (filePath) => {
			counters.stats.push(filePath);
			const fileStat = await getFileStats(filePath);

			return fileStat === null ? null : { size: fileStat.size, mtimeMs: fileStat.mtimeMs, isFile: fileStat.isFile() };
		},
		discover: async (paths, signal) => {
			counters.fullWalks++;

			return await fileScannerService.scanWithStatsDetailed({ paths, signal });
		},
		guard: removalGuard,
		cleaner: staleArtifactCleaner,
		optimizeDatabase: () => {
			counters.optimizations++;
		},
	});
}

interface OverlapRow {
	id: string;
	filePath: string;
	size: number | null;
	sourceMtimeMs: number | null;
}

interface OverlapCounters {
	fetchCount: number;
	cleaned: string[][];
	optimizations: number;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolveDeferred!: () => void;
	const promise = new Promise<void>((_resolve) => {
		resolveDeferred = _resolve;
	});

	return { promise, resolve: resolveDeferred };
}

function overlapRows(count: number, root: string): OverlapRow[] {
	return Array.from({ length: count }, (_, index) => ({
		id: `row-${String(index).padStart(6, "0")}`,
		filePath: `${root}/f-${index}.mkv`,
		size: 5,
		sourceMtimeMs: 1000,
	}));
}

function tick(): Promise<void> {
	return new Promise<void>((resolve) => {
		setTimeout(resolve, 0);
	});
}

function overlappingScanner(
	counters: OverlapCounters,
	options: {
		rows: OverlapRow[];
		discover: (_paths: string[], signal?: AbortSignal) => Promise<ScanWithStatsResult>;
		onFetch?: ((fetchNumber: number) => Promise<void> | void) | undefined;
	},
): ScannerService {
	return new ScannerService({
		findStatsPage: async (_libraryId, cursor, limit) => {
			counters.fetchCount++;
			if (options.onFetch) await options.onFetch(counters.fetchCount);
			const eligible = cursor === undefined ? options.rows : options.rows.filter((row) => row.id > cursor);

			return eligible.slice(0, limit);
		},
		findStatsPathPage: () => {
			throw new Error("path page must not be called for a multi-root scan");
		},
		findStatsByPaths: async () => [],
		statChangedPath: async () => null,
		discover: options.discover,
		guard: {
			assess: async (input) => ({
				removedFiles: input.candidates,
				storageUnavailable: false,
				massRemoval: false,
				skipRemovals: false,
			}),
		},
		cleaner: {
			cleanup: (_libraryId, removed) => {
				counters.cleaned.push([...removed]);
				return Promise.resolve();
			},
		},
		optimizeDatabase: () => {
			counters.optimizations++;
		},
	});
}

describe("ScannerService.scanPaths against the library rows", () => {
	test("returns empty results and removes nothing when no paths are given", async () => {
		const client = db.client();
		const mediaFileId = await insertMovieMediaFile(client, join(libraryRoot, "a.mkv"), "movie-a");
		const libraryId = await libraryIdOf(client, mediaFileId);

		const result = await scannerService.scanPaths(libraryId, "movie", []);

		expect(result).toEqual({
			filePaths: [],
			newFilePaths: [],
			changedMediaFileIds: [],
			unchangedFilePaths: [],
			removedFilePaths: [],
			incompleteRoots: [],
		});
		expect(await remainingMediaIds(client, libraryId)).toEqual([mediaFileId]);
	});

	test("reports only unknown files as new and leaves rows outside the scan roots alone", async () => {
		const client = db.client();
		const newFile = await writeVideo("a.mkv");
		const knownFile = await writeVideo("b.mkv");
		const knownId = await insertRow(client, knownFile, "movie-b", await ingestedStats(knownFile));
		const outsideId = await insertRow(client, "/elsewhere/outside.mkv", "movie-outside");
		const libraryId = await libraryIdOf(client, knownId);

		const result = await scannerService.scanPaths(libraryId, "movie", [libraryRoot]);

		expect(result.filePaths.toSorted()).toEqual([knownFile, newFile].toSorted());
		expect(result.newFilePaths).toEqual([newFile]);
		expect(result.changedMediaFileIds).toEqual([]);
		expect(result.unchangedFilePaths).toEqual([knownFile]);
		expect(result.removedFilePaths).toEqual([]);
		expect(await remainingMediaIds(client, libraryId)).toEqual([knownId, outsideId].toSorted());
	});

	test.each([
		["size", { size: 999 }],
		["mtime", { sourceMtimeMs: 1 }],
	])("flags a file whose %s drifted from the row it was ingested with", async (_field, drift) => {
		const client = db.client();
		const filePath = await writeVideo("a.mkv");
		const mediaFileId = await insertRow(client, filePath, "movie-a", { ...(await ingestedStats(filePath)), ...drift });
		const libraryId = await libraryIdOf(client, mediaFileId);

		const result = await scannerService.scanPaths(libraryId, "movie", [libraryRoot]);

		expect(result.changedMediaFileIds).toEqual([mediaFileId]);
	});

	test("removes the row of a file that is gone while its library root is still reachable", async () => {
		const client = db.client();
		const survivingFile = await writeVideo("b.mkv");
		const survivingId = await insertRow(client, survivingFile, "movie-b", await ingestedStats(survivingFile));
		await insertRow(client, join(libraryRoot, "a.mkv"), "movie-a");
		const libraryId = await libraryIdOf(client, survivingId);

		const result = await scannerService.scanPaths(libraryId, "movie", [libraryRoot]);

		expect(result.removedFilePaths).toEqual([join(libraryRoot, "a.mkv")]);
		expect(await remainingMediaIds(client, libraryId)).toEqual([survivingId]);
	});

	test("compares a path-scoped removal against that path's own rows, not the whole library", async () => {
		const client = db.client();
		const pathA = join(workDir, "path-a");
		const pathB = join(workDir, "path-b");
		await mkdir(pathA);
		await mkdir(pathB);
		await writeFile(join(pathA, "survivor.mkv"), "video");

		const rootARowIds: string[] = [];
		for (const index of [1, 2, 3, 4, 5, 6]) {
			rootARowIds.push(await insertRow(client, join(pathA, `gone-${index}.mkv`), `movie-a-${index}`));
		}
		// Ten rows in another path make the library-wide half much larger than
		// the five candidates this path-scoped scan would remove.
		for (const index of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
			await insertRow(client, join(pathB, `other-${index}.mkv`), `movie-b-${index}`);
		}
		const firstRootAId = rootARowIds[0];
		if (!firstRootAId) throw new Error("Expected a row in path A");
		const libraryId = await libraryIdOf(client, firstRootAId);

		const result = await scannerService.scanPaths(libraryId, "movie", [pathA]);

		expect(result.removedFilePaths).toEqual([]);
		expect(await remainingMediaIds(client, libraryId)).toEqual(expect.arrayContaining(rootARowIds));
	});

	test("keeps every row when the scan finds drastically fewer files than the database", async () => {
		const client = db.client();
		const firstId = await insertRow(client, join(libraryRoot, "gone-1.mkv"), "movie-gone-1");
		const libraryId = await libraryIdOf(client, firstId);
		const ids = [firstId];
		for (const index of [2, 3, 4, 5, 6]) {
			ids.push(await insertRow(client, join(libraryRoot, `gone-${index}.mkv`), `movie-gone-${index}`));
		}
		const newFile = await writeVideo("new.mkv");

		const result = await scannerService.scanPaths(libraryId, "movie", [libraryRoot]);

		expect(result.newFilePaths).toEqual([newFile]);
		expect(result.removedFilePaths).toEqual([]);
		expect(await remainingMediaIds(client, libraryId)).toEqual(ids.toSorted());
	});
});

describe("ScannerService.scanPaths single-root range", () => {
	test("leaves rows under a sibling root sharing the scanned root's string prefix untouched", async () => {
		const client = db.client();
		const scannedRoot = join(workDir, "tv");
		const siblingRoot = join(workDir, "tv2");
		await mkdir(scannedRoot);
		await mkdir(siblingRoot);
		const survivor = join(scannedRoot, "survivor.mkv");
		await writeFile(survivor, "video");
		const survivorId = await insertRow(client, survivor, "movie-survivor", await ingestedStats(survivor));
		const siblingId = await insertRow(client, join(siblingRoot, "gone.mkv"), "movie-sibling-gone");
		const libraryId = await libraryIdOf(client, survivorId);

		const result = await scannerService.scanPaths(libraryId, "movie", [scannedRoot]);

		expect(result.unchangedFilePaths).toEqual([survivor]);
		expect(result.removedFilePaths).toEqual([]);
		expect(await remainingMediaIds(client, libraryId)).toEqual([siblingId, survivorId].toSorted());
	});
});

describe("ScannerService.scanPaths across roots", () => {
	test("diffs files across several roots as one admitted set", async () => {
		const client = db.client();
		const secondRoot = join(workDir, "second");
		await mkdir(secondRoot);
		const newFile = await writeVideo("a.mkv");
		const knownFile = join(secondRoot, "known.mkv");
		await writeFile(knownFile, "video");
		const knownId = await insertRow(client, knownFile, "movie-known-second", await ingestedStats(knownFile));
		const secondNewFile = join(secondRoot, "new.mkv");
		await writeFile(secondNewFile, "video");
		const libraryId = await libraryIdOf(client, knownId);

		const result = await scannerService.scanPaths(libraryId, "movie", [libraryRoot, secondRoot]);

		expect(result.filePaths.toSorted()).toEqual([newFile, knownFile, secondNewFile].toSorted());
		expect(result.newFilePaths.toSorted()).toEqual([newFile, secondNewFile].toSorted());
		expect(result.changedMediaFileIds).toEqual([]);
		expect(result.unchangedFilePaths).toEqual([knownFile]);
		expect(result.removedFilePaths).toEqual([]);
		expect(await remainingMediaIds(client, libraryId)).toEqual([knownId]);
	});
});

describe("ScannerService.scanPaths range files", () => {
	test("re-ingests a range file that owns fewer rows than its name spans", async () => {
		const client = db.client();
		const show = await seedShow(client);
		const rangeFile = await writeVideo("Show.S01E01-E03.mkv");
		await insertEpisodeFile(client, show, rangeFile, 1);

		const result = await scannerService.scanPaths(show.libraryId, "tv_show", [libraryRoot]);

		expect(result.newFilePaths).toEqual([rangeFile]);
	});

	test("does not re-ingest a range file once every covered episode has a row", async () => {
		const client = db.client();
		const show = await seedShow(client);
		const rangeFile = await writeVideo("Show.S01E01-E03.mkv");
		for (const episodeNumber of [1, 2, 3]) await insertEpisodeFile(client, show, rangeFile, episodeNumber);

		const result = await scannerService.scanPaths(show.libraryId, "tv_show", [libraryRoot]);

		expect(result.newFilePaths).toEqual([]);
	});

	test("does not re-ingest a range longer than the supported episode span", async () => {
		const client = db.client();
		const show = await seedShow(client);
		const rangeFile = await writeVideo("Show.S01E01-E99.mkv");
		await insertEpisodeFile(client, show, rangeFile, 1);

		const result = await scannerService.scanPaths(show.libraryId, "tv_show", [libraryRoot]);

		expect(result.newFilePaths).toEqual([]);
	});

	// Every range-tail shape the parser produces must survive the prefilter in
	// collectNewFiles: one row for a multi-episode file is never enough.
	test.each([
		"Show.S1E1-E5.mkv",
		"Show.S01E01-05.mkv",
		"Show.S01E01E02.mkv",
		"Show.S01E01.E03.mkv",
		"Show.S01E01_E03.mkv",
		"Show S01E01 E03.mkv",
		"show.s01e01-e03.1080p.mkv",
		"Show 1x01-05.mkv",
		"Show.S01E01 [tmdbid-123]-E05.mkv",
	])("re-ingests the under-rowed range file %s", async (name) => {
		const client = db.client();
		const show = await seedShow(client);
		const rangeFile = await writeVideo(name);
		await insertEpisodeFile(client, show, rangeFile, 1);

		const result = await scannerService.scanPaths(show.libraryId, "tv_show", [libraryRoot]);

		expect(result.newFilePaths).toEqual([rangeFile]);
	});
});

describe("ScannerService.scanChangedPaths", () => {
	test("re-probes one changed file without walking or paging the library", async () => {
		const client = db.client();
		const changed = await writeVideo("changed.mkv");
		await writeVideo("untouched.mkv");
		const mediaFileId = await insertRow(client, changed, "movie-a", await ingestedStats(changed));
		const libraryId = await libraryIdOf(client, mediaFileId);
		await client.update(schema.mediaFiles).set({ size: 999 }).where(eq(schema.mediaFiles.id, mediaFileId));
		const counters = emptyCounters();

		const result = await countingScanner(counters).scanChangedPaths(libraryId, "movie", [libraryRoot], [changed]);

		expect(result.filePaths).toEqual([changed]);
		expect(result.changedMediaFileIds).toEqual([mediaFileId]);
		expect(result.newFilePaths).toEqual([]);
		expect(counters.stats).toEqual([changed]);
		expect(counters.fullWalks).toBe(0);
		expect(counters.pageScans).toBe(0);
		expect(counters.pathQueries).toBe(1);
		expect(counters.optimizations).toBe(1);
	});

	test("reports only a brand-new changed file as ingest work", async () => {
		const client = db.client();
		const known = await writeVideo("known.mkv");
		const newFile = await writeVideo("new.mkv");
		const knownId = await insertRow(client, known, "movie-known", await ingestedStats(known));
		const libraryId = await libraryIdOf(client, knownId);
		const counters = emptyCounters();

		const result = await countingScanner(counters).scanChangedPaths(libraryId, "movie", [libraryRoot], [newFile]);

		expect(result.newFilePaths).toEqual([newFile]);
		expect(result.changedMediaFileIds).toEqual([]);
		expect(result.filePaths).toEqual([newFile]);
		expect(counters.stats).toEqual([newFile]);
		expect(counters.fullWalks).toBe(0);
		expect(await remainingMediaIds(client, libraryId)).toEqual([knownId]);
	});

	test("skips database maintenance when a watched file did not change", async () => {
		const client = db.client();
		const filePath = await writeVideo("same.mkv");
		const mediaFileId = await insertRow(client, filePath, "movie-a", await ingestedStats(filePath));
		const libraryId = await libraryIdOf(client, mediaFileId);
		const counters = emptyCounters();

		const result = await countingScanner(counters).scanChangedPaths(libraryId, "movie", [libraryRoot], [filePath]);

		expect(result.changedMediaFileIds).toEqual([]);
		expect(result.newFilePaths).toEqual([]);
		expect(result.unchangedFilePaths).toEqual([filePath]);
		expect(counters.optimizations).toBe(0);
	});

	test("purges a deleted changed file through the removal guard", async () => {
		const client = db.client();
		const filePath = await writeVideo("gone.mkv");
		const mediaFileId = await insertRow(client, filePath, "movie-a", await ingestedStats(filePath));
		const libraryId = await libraryIdOf(client, mediaFileId);
		await unlink(filePath);
		const counters = emptyCounters();

		const result = await countingScanner(counters).scanChangedPaths(libraryId, "movie", [libraryRoot], [filePath]);

		expect(result.removedFilePaths).toEqual([filePath]);
		expect(await remainingMediaIds(client, libraryId)).toEqual([]);
		expect(counters.stats).toEqual([filePath]);
		expect(counters.fullWalks).toBe(0);
	});

	test("walks the whole path when a changed path turns out to be a directory", async () => {
		const client = db.client();
		const newFile = await writeVideo("new.mkv");
		const known = await writeVideo("known.mkv");
		const knownId = await insertRow(client, known, "movie-known", await ingestedStats(known));
		const libraryId = await libraryIdOf(client, knownId);
		const directory = join(libraryRoot, "season");
		await mkdir(directory);
		const counters = emptyCounters();

		const result = await countingScanner(counters).scanChangedPaths(libraryId, "movie", [libraryRoot], [directory]);

		expect(counters.stats).toEqual([directory]);
		expect(counters.fullWalks).toBe(1);
		expect(result.newFilePaths).toEqual([newFile]);
	});

	test("walks the whole path when more than 256 files changed", async () => {
		const client = db.client();
		const newFile = await writeVideo("new.mkv");
		const known = await writeVideo("known.mkv");
		const knownId = await insertRow(client, known, "movie-known", await ingestedStats(known));
		const libraryId = await libraryIdOf(client, knownId);
		const counters = emptyCounters();
		const paths = Array.from({ length: 257 }, (_, index) => join(libraryRoot, `file-${index}.mkv`));

		const result = await countingScanner(counters).scanChangedPaths(libraryId, "movie", [libraryRoot], paths);

		expect(counters.stats).toEqual([]);
		expect(counters.fullWalks).toBe(1);
		expect(result.newFilePaths).toEqual([newFile]);
	});
});

describe("ScannerService.scanPaths overlapping discovery", () => {
	test("buffers DB pages during discovery and diffs files across both roots", async () => {
		const secondRoot = join(workDir, "second-overlap");
		await mkdir(secondRoot);
		const unchangedPath = join(libraryRoot, "unchanged.mkv");
		const changedPath = join(libraryRoot, "changed.mkv");
		const gonePath = join(secondRoot, "gone.mkv");
		const newPath = join(secondRoot, "new.mkv");
		const rows: OverlapRow[] = [
			{ id: "id-01", filePath: unchangedPath, size: 5, sourceMtimeMs: 1000 },
			{ id: "id-02", filePath: changedPath, size: 999, sourceMtimeMs: 1000 },
			{ id: "id-03", filePath: gonePath, size: 5, sourceMtimeMs: 1000 },
			{ id: "id-04", filePath: "/elsewhere/outside.mkv", size: 5, sourceMtimeMs: 1000 },
		];
		const firstFetch = deferred();
		const counters: OverlapCounters = { fetchCount: 0, cleaned: [], optimizations: 0 };
		const scanner = overlappingScanner(counters, {
			rows,
			onFetch: (fetchNumber) => {
				if (fetchNumber === 1) firstFetch.resolve();
			},
			// Discovery cannot finish until the first DB page was fetched: a
			// sequential scan would deadlock here instead of diffing.
			discover: async () => {
				await firstFetch.promise;

				return {
					entries: new Map<string, ScannedFileEntry>([
						[unchangedPath, { filePath: unchangedPath, size: 5, mtimeMs: 1000 }],
						[changedPath, { filePath: changedPath, size: 5, mtimeMs: 1000 }],
						[newPath, { filePath: newPath, size: 5, mtimeMs: 1000 }],
					]),
					incompleteRoots: [],
				};
			},
		});

		const result = await scanner.scanPaths("lib-overlap", "movie", [libraryRoot, secondRoot]);

		expect(result.filePaths.toSorted()).toEqual([changedPath, unchangedPath, newPath].toSorted());
		expect(result.newFilePaths).toEqual([newPath]);
		expect(result.changedMediaFileIds).toEqual(["id-02"]);
		expect(result.unchangedFilePaths).toEqual([unchangedPath]);
		expect(result.removedFilePaths).toEqual([gonePath]);
		expect(counters.cleaned).toEqual([[gonePath]]);
		expect(counters.fetchCount).toBe(1);
	});

	test("reports the roots discovery could not fully list as incomplete", async () => {
		const secondRoot = join(workDir, "second-incomplete");
		await mkdir(secondRoot);
		const counters: OverlapCounters = { fetchCount: 0, cleaned: [], optimizations: 0 };
		const scanner = overlappingScanner(counters, {
			rows: [],
			discover: async () => ({ entries: new Map<string, ScannedFileEntry>(), incompleteRoots: [secondRoot] }),
		});

		const result = await scanner.scanPaths("lib-overlap", "movie", [libraryRoot, secondRoot]);

		expect(result.incompleteRoots).toEqual([secondRoot]);
		expect(result.filePaths).toEqual([]);
	});

	test("stops buffering after the in-flight page when the caller aborts discovery", async () => {
		const secondRoot = join(workDir, "second-abort-discovery");
		await mkdir(secondRoot);
		const controller = new AbortController();
		const firstFetch = deferred();
		const secondFetchStarted = deferred();
		const releaseSecondFetch = deferred();
		const releaseDiscovery = deferred();
		const counters: OverlapCounters = { fetchCount: 0, cleaned: [], optimizations: 0 };
		const scanner = overlappingScanner(counters, {
			rows: overlapRows(10001, libraryRoot),
			onFetch: async (fetchNumber) => {
				if (fetchNumber === 1) firstFetch.resolve();
				if (fetchNumber === 2) {
					secondFetchStarted.resolve();
					await releaseSecondFetch.promise;
				}
			},
			discover: async (_paths, signal) => {
				await releaseDiscovery.promise;
				signal?.throwIfAborted();

				return { entries: new Map<string, ScannedFileEntry>(), incompleteRoots: [] };
			},
		});

		const scan = scanner.scanPaths("lib-overlap", "movie", [libraryRoot, secondRoot], controller.signal);
		await firstFetch.promise;
		await secondFetchStarted.promise;
		controller.abort();
		releaseDiscovery.resolve();
		releaseSecondFetch.resolve();
		let caught: unknown;
		try {
			await scan;
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(DomainError);
		expect((caught as DomainError).code).toBe("scan.failed");
		expect((caught as DomainError).category).toBe("internal");
		expect(counters.fetchCount).toBe(2);
		expect(counters.cleaned).toEqual([]);
	});
});

describe("ScannerService.scanPaths overlapping discovery failures", () => {
	test("keeps the discovery failure when a DB page also fails and stops fetching", async () => {
		const secondRoot = join(workDir, "second-both-fail");
		await mkdir(secondRoot);
		const secondFetchStarted = deferred();
		const releaseSecondFetch = deferred();
		const releaseDiscovery = deferred();
		const counters: OverlapCounters = { fetchCount: 0, cleaned: [], optimizations: 0 };
		const scanner = overlappingScanner(counters, {
			rows: overlapRows(10001, libraryRoot),
			onFetch: async (fetchNumber) => {
				if (fetchNumber === 2) {
					secondFetchStarted.resolve();
					await releaseSecondFetch.promise;
				}
				if (fetchNumber === 3) throw new Error("db boom");
			},
			discover: async () => {
				await releaseDiscovery.promise;
				throw new Error("discover boom");
			},
		});

		const scan = scanner.scanPaths("lib-overlap", "movie", [libraryRoot, secondRoot]);
		await secondFetchStarted.promise;
		releaseDiscovery.resolve();
		// Let the discovery failure settle the producer stop before the
		// in-flight page is released, so no further fetch can start.
		await tick();
		releaseSecondFetch.resolve();
		let caught: unknown;
		try {
			await scan;
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(DomainError);
		expect((caught as DomainError).code).toBe("scan.failed");
		expect(((caught as DomainError).cause as Error).message).toBe("discover boom");
		expect(counters.fetchCount).toBe(2);
	});
	test("fails the scan when a buffered DB page fails", async () => {
		const secondRoot = join(workDir, "second-db-fail");
		await mkdir(secondRoot);
		const counters: OverlapCounters = { fetchCount: 0, cleaned: [], optimizations: 0 };
		const scanner = overlappingScanner(counters, {
			rows: overlapRows(6000, libraryRoot),
			onFetch: (fetchNumber) => {
				if (fetchNumber === 2) throw new Error("db boom");
			},
			discover: async () => ({
				entries: new Map<string, ScannedFileEntry>([
					[join(libraryRoot, "f-0.mkv"), { filePath: join(libraryRoot, "f-0.mkv"), size: 5, mtimeMs: 1000 }],
				]),
				incompleteRoots: [],
			}),
		});

		let caught: unknown;
		try {
			await scanner.scanPaths("lib-overlap", "movie", [libraryRoot, secondRoot]);
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(DomainError);
		expect((caught as DomainError).code).toBe("scan.failed");
		expect((caught as DomainError).category).toBe("internal");
		expect(((caught as DomainError).cause as Error).message).toBe("db boom");
		expect(counters.fetchCount).toBe(2);
	});
});

describe("ScannerService.scanPaths overlapping discovery cancellation", () => {
	test("cancels the scan when the caller aborts while a DB page is in flight", async () => {
		const secondRoot = join(workDir, "second-abort-page");
		await mkdir(secondRoot);
		const controller = new AbortController();
		const counters: OverlapCounters = { fetchCount: 0, cleaned: [], optimizations: 0 };
		const scanner = overlappingScanner(counters, {
			rows: overlapRows(10001, libraryRoot),
			onFetch: (fetchNumber) => {
				if (fetchNumber === 2) controller.abort();
			},
			discover: async () => ({
				entries: new Map<string, ScannedFileEntry>([
					[join(libraryRoot, "f-0.mkv"), { filePath: join(libraryRoot, "f-0.mkv"), size: 5, mtimeMs: 1000 }],
				]),
				incompleteRoots: [],
			}),
		});

		let caught: unknown;
		try {
			await scanner.scanPaths("lib-overlap", "movie", [libraryRoot, secondRoot], controller.signal);
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(CancellationError);
		expect(counters.fetchCount).toBe(2);
	});
});
