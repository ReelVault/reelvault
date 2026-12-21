import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { insertLibraries, insertLibraryPaths, insertWorkerOperations } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { librariesService } from "./libraries.service";
import { libraryWatcherService } from "./watching/library-watcher.service";

const { client } = useTestDatabase();

const stubs: Array<{ restore(): void }> = [];
const tempDirs: string[] = [];

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	for (const dir of tempDirs.splice(0)) removeTreeSync(dir);
});

describe("library health", () => {
	test("health reports each path on disk, the watcher's view of it and the last finished scan", async () => {
		const root = mkdtempSync(join(tmpdir(), "reelvault-health-"));
		tempDirs.push(root);
		const existing = join(root, "movies");
		mkdirSync(existing);
		const missing = join(root, "unmounted");

		await insertLibraries(client(), [
			{ id: "lib-1", name: "Movies", type: "movies" },
			{ id: "lib-2", name: "Archive", type: "movies" },
		]);
		await insertLibraryPaths(client(), [
			{ id: "p-existing", libraryId: "lib-1", stableKey: "lib-1:existing", path: existing },
			{ id: "p-missing", libraryId: "lib-1", stableKey: "lib-1:missing", path: missing },
		]);
		await insertWorkerOperations(client(), {
			id: "scan-old",
			type: "library-scanning",
			referenceType: "library",
			referenceId: "lib-1",
			status: "completed",
			createdAt: new Date("2026-10-01T10:00:00.000Z"),
		});

		// The watcher's failure state comes from the OS (EACCES here), so the watcher stands in for it.
		stubs.push(
			stubMethod(libraryWatcherService, "getUnwatchablePaths", () => [
				{
					libraryId: "lib-1",
					pathId: "p-existing",
					path: existing,
					reason: "watch_failed: EACCES: permission denied",
					since: 1_700_000_000_000,
				},
			]),
		);

		const health = await librariesService.getHealth();

		expect(health.data).toHaveLength(2);
		expect(health.data).toContainEqual({
			libraryId: "lib-1",
			lastScanAt: "2026-10-01T10:00:00.000Z",
			paths: [
				{
					pathId: "p-existing",
					path: existing,
					exists: true,
					isDirectory: true,
					watchStatus: "unwatchable",
					unwatchableCode: "library.watch_failed",
					unwatchableSince: new Date(1_700_000_000_000).toISOString(),
				},
				{ pathId: "p-missing", path: missing, exists: false, isDirectory: false, watchStatus: "watching" },
			],
		});
		expect(health.data).toContainEqual({ libraryId: "lib-2", lastScanAt: null, paths: [] });
	});

	test("one library's health is read from its own paths without the global library page", async () => {
		const root = mkdtempSync(join(tmpdir(), "reelvault-health-one-"));
		tempDirs.push(root);
		const existing = join(root, "movies");
		mkdirSync(existing);
		const otherExisting = join(root, "shows");
		mkdirSync(otherExisting);
		const missing = join(root, "unmounted");

		await insertLibraries(client(), [
			{ id: "lib-1", name: "Movies", type: "movies" },
			{ id: "lib-2", name: "Archive", type: "movies" },
		]);
		await insertLibraryPaths(client(), [
			{ id: "p-existing", libraryId: "lib-1", stableKey: "lib-1:existing", path: existing },
			{ id: "p-missing", libraryId: "lib-1", stableKey: "lib-1:missing", path: missing },
			{ id: "p-other", libraryId: "lib-2", stableKey: "lib-2:existing", path: otherExisting },
		]);
		await insertWorkerOperations(client(), [
			{
				id: "scan-own",
				type: "library-scanning",
				referenceType: "library",
				referenceId: "lib-1",
				status: "completed",
				createdAt: new Date("2026-10-01T10:00:00.000Z"),
			},
			{
				id: "scan-other",
				type: "library-scanning",
				referenceType: "library",
				referenceId: "lib-2",
				status: "completed",
				createdAt: new Date("2026-10-09T10:00:00.000Z"),
			},
		]);

		// The global health read starts from the library page; the one-library read must not need it,
		// and its last-scan lookup names only the requested library.
		stubs.push(stubMethod(librariesRepository, "findPage", () => Promise.reject(new Error("global page must not be read"))));
		const requestedScanIds: string[][] = [];
		const realFindLatestScanTimes = workerOperationRepository.findLatestLibraryScanTimes.bind(workerOperationRepository);
		stubs.push(
			stubMethod(workerOperationRepository, "findLatestLibraryScanTimes", (libraryIds: readonly string[]) => {
				requestedScanIds.push([...libraryIds]);

				return realFindLatestScanTimes(libraryIds);
			}),
		);

		const health = await librariesService.getHealthForLibrary("lib-1");

		expect(health).toEqual({
			libraryId: "lib-1",
			lastScanAt: "2026-10-01T10:00:00.000Z",
			paths: [
				{ pathId: "p-existing", path: existing, exists: true, isDirectory: true, watchStatus: "watching" },
				{ pathId: "p-missing", path: missing, exists: false, isDirectory: false, watchStatus: "watching" },
			],
		});
		expect(requestedScanIds).toEqual([["lib-1"]]);
	});
});

describe("library health with shared paths", () => {
	test("one library's health uses the path rows a detail read shares instead of reading them again", async () => {
		const root = mkdtempSync(join(tmpdir(), "reelvault-health-shared-"));
		tempDirs.push(root);
		const existing = join(root, "movies");
		mkdirSync(existing);

		await insertLibraries(client(), { id: "lib-shared", name: "Shared", type: "movies" });
		await insertLibraryPaths(client(), [{ id: "p-shared", libraryId: "lib-shared", stableKey: "lib-shared:root", path: existing }]);
		// The shared read is the only path read: a second one would hit this stub.
		stubs.push(stubMethod(librariesRepository, "findHealthPaths", () => Promise.reject(new Error("paths must not be read again"))));

		const sharedPaths = await librariesService.getHealthPaths("lib-shared");
		const health = await librariesService.getHealthForLibrary("lib-shared", Promise.resolve(sharedPaths));

		expect(health).toEqual({
			libraryId: "lib-shared",
			lastScanAt: null,
			paths: [{ pathId: "p-shared", path: existing, exists: true, isDirectory: true, watchStatus: "watching" }],
		});
	});
});

describe("library health page read", () => {
	test("the health report reads the library page without stats (the call is the invariant: health stats each path itself)", async () => {
		const root = mkdtempSync(join(tmpdir(), "reelvault-health-skipstats-"));
		tempDirs.push(root);
		await insertLibraries(client(), { id: "lib-skipstats", name: "Skip stats", type: "movies" });
		await insertLibraryPaths(client(), [{ id: "p-skipstats", libraryId: "lib-skipstats", stableKey: "lib-skipstats:root", path: root }]);

		const realFindPage = librariesRepository.findPage.bind(librariesRepository);
		const readOptions: unknown[] = [];
		stubs.push(
			stubMethod(librariesRepository, "findPage", (...args) => {
				readOptions.push(args[1]);

				return realFindPage(...args);
			}),
		);

		const health = await librariesService.getHealth();

		// Dropping { skipStats: true } makes the page read run the COUNT+SUM over media files the health
		// fragment never returns; the paths must still be loaded, since each one is stat-ed below.
		expect(readOptions).toEqual([{ skipStats: true }]);
		expect(health.data).toContainEqual({
			libraryId: "lib-skipstats",
			lastScanAt: null,
			paths: [{ pathId: "p-skipstats", path: root, exists: true, isDirectory: true, watchStatus: "watching" }],
		});
	});
});
