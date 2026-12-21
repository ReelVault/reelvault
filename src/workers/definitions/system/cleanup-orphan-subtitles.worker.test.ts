import { afterAll, afterEach, expect, test } from "bun:test";
import { join } from "node:path";

import type { Logger } from "@reelvault/sdk/common";

import { serverConfig } from "@/config/server/server.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import {
	directoryExists as actualDirectoryExists,
	scanFilesWithStats as actualScanFilesWithStats,
} from "@/utils/filesystem/directory.utils";
import { deleteFile as actualDeleteFile } from "@/utils/filesystem/file.utils";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { cleanupOrphanSubtitlesWorker } from "./cleanup-orphan-subtitles.worker";

// The mocks replace the modules, so the real implementations are captured
// before they land: a mock that called back into the module it replaces would
// recurse. The subtitle rows are real: the sweep reads them from the test database.
const db = useTestDatabase();
const realDirectoryExists = actualDirectoryExists;
const realScanFilesWithStats = actualScanFilesWithStats;
const realDeleteFile = actualDeleteFile;

let directoryExistsImpl = realDirectoryExists;
let scanFilesWithStatsImpl = realScanFilesWithStats;
let deleteFileImpl: (path: string) => Promise<boolean> = realDeleteFile;
mockModuleWithRealExports("@/utils/filesystem/directory.utils", {
	directoryExists: (path: string) => directoryExistsImpl(path),
	scanFilesWithStats: (...args: Parameters<typeof scanFilesWithStatsImpl>) => scanFilesWithStatsImpl(...args),
});
mockModuleWithRealExports("@/utils/filesystem/file.utils", {
	deleteFile: (path: string) => deleteFileImpl(path),
});

const HOUR_MS = 3_600_000;

afterEach(() => {
	directoryExistsImpl = realDirectoryExists;
	scanFilesWithStatsImpl = realScanFilesWithStats;
	deleteFileImpl = realDeleteFile;
});

// The next test file must get the real modules back.
afterAll(() => {
	restoreModuleMocks();
});

function noopLogger(): Logger {
	const noop = () => undefined;

	return {
		trace: noop,
		debug: noop,
		info: noop,
		warn: noop,
		error: noop,
		fatal: noop,
		child: () => noopLogger(),
		time: () => () => undefined,
	};
}

async function runSweep() {
	return await cleanupOrphanSubtitlesWorker.handler({
		taskId: "task-1",
		workerId: "clean-up-orphan-subtitles",
		operationId: "operation-1",
		data: undefined,
		attempt: 1,
		signal: new AbortController().signal,
		updateProgress: () => Promise.resolve(),
		extendTimeout: () => undefined,
		logger: noopLogger(),
	});
}

test("deletes only extracted files without a subtitle row", async () => {
	const olderThanGrace = Date.now() - HOUR_MS;
	const mediaFileId = await insertMovieMediaFile(db.client(), "/media/Keep (2020)/keep.mkv", "metadata-keep");
	await db.client().insert(schema.subtitles).values({
		id: "keep",
		mediaFileId,
		language: "en",
		format: "vtt",
		type: "external",
		filePath: "/subs/keep.vtt",
		streamIndex: null,
	});
	const subtitlesRoot = serverConfig.paths.subtitles;
	const keepPath = join(subtitlesRoot, "keep.vtt");
	const orphanPath = join(subtitlesRoot, "orphan.vtt");
	directoryExistsImpl = (path) => Promise.resolve(path === subtitlesRoot);
	scanFilesWithStatsImpl = () =>
		Promise.resolve([
			{ filePath: keepPath, size: 10, mtimeMs: olderThanGrace },
			{ filePath: orphanPath, size: 10, mtimeMs: olderThanGrace },
		]);
	const deleted: string[] = [];
	deleteFileImpl = (path: string) => {
		deleted.push(path);

		return Promise.resolve(true);
	};

	const result = await runSweep();

	expect(deleted).toEqual([orphanPath]);
	expect(result).toEqual({ success: true, deleted: 1 });
});

test("keeps an orphan newer than the grace period — an extraction may still be running", async () => {
	const subtitlesRoot = serverConfig.paths.subtitles;
	directoryExistsImpl = (path) => Promise.resolve(path === subtitlesRoot);
	scanFilesWithStatsImpl = () => Promise.resolve([{ filePath: join(subtitlesRoot, "orphan.vtt"), size: 10, mtimeMs: Date.now() }]);
	deleteFileImpl = () => Promise.resolve(true);

	const result = await runSweep();

	expect(result).toEqual({ success: true, deleted: 0 });
});

test("removes an orphan from the path-keyed tree and keeps a referenced rendition", async () => {
	const olderThanGrace = Date.now() - HOUR_MS;
	const mediaFileId = await insertMovieMediaFile(db.client(), "/media/Keep (2020)/keep.mkv", "metadata-keep-path");
	await db.client().insert(schema.subtitles).values({
		id: "keep",
		mediaFileId,
		language: "en",
		format: "vtt",
		type: "external",
		filePath: "/subs/keep.vtt",
		streamIndex: null,
	});
	const byPathRoot = join(serverConfig.paths.subtitles, "by-path");
	directoryExistsImpl = (path) => Promise.resolve(path === byPathRoot);
	scanFilesWithStatsImpl = (basePath) =>
		Promise.resolve(
			basePath === byPathRoot
				? [
						{ filePath: join(byPathRoot, "ab", "hash", "keep.vtt"), size: 10, mtimeMs: olderThanGrace },
						{ filePath: join(byPathRoot, "ab", "hash", "orphan.vtt"), size: 10, mtimeMs: olderThanGrace },
					]
				: [],
		);
	const deleted: string[] = [];
	deleteFileImpl = (path: string) => {
		deleted.push(path);

		return Promise.resolve(true);
	};

	const result = await runSweep();

	expect(deleted).toEqual([join(byPathRoot, "ab", "hash", "orphan.vtt")]);
	expect(result).toEqual({ success: true, deleted: 1 });
});
