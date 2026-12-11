import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { serverConfig } from "@/config/server/server.config";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import {
	computeDownloadPathKey,
	downloadDirectoryForPath,
	parseDownloadManifest,
	readDownloadManifest,
	serializeDownloadManifest,
	writeDownloadManifest,
} from "./download-storage.utils";

const FILE_PATH = "/media/movie.mkv";
const PATH_KEY = "2fbe707d07870b25e4d11c15107542d2cda6e52751f451a5147dd4fb7b820b6f";
const TEST_DIRECTORY = join(serverConfig.paths.downloads, "manifest-test");

afterEach(() => removeTreeSync(TEST_DIRECTORY));

describe("download storage identity", () => {
	test("keys the source path and quality without a database row", () => {
		expect(computeDownloadPathKey(FILE_PATH, "720p-mobile")).toBe(PATH_KEY);
	});

	test("stores the artifact under a bounded path-keyed prefix", () => {
		expect(downloadDirectoryForPath(FILE_PATH, "720p-mobile")).toBe(
			join(serverConfig.paths.downloads, "by-path", "2f", PATH_KEY, "720p-mobile"),
		);
	});
});

describe("download manifest", () => {
	test("round-trips the identity a fresh database needs", () => {
		const manifest = {
			version: 1 as const,
			pathKey: PATH_KEY,
			filePath: FILE_PATH,
			sourceSize: 1_000,
			sourceMtimeMs: 1_700_000_000_000,
			quality: "720p-mobile",
			fileName: "Movie.720p-mobile.mp4",
			profileId: "profile-1",
		};

		expect(parseDownloadManifest(serializeDownloadManifest(manifest))).toEqual(manifest);
	});

	test("rejects a manifest from another format version", () => {
		const raw = JSON.stringify({ version: 2, pathKey: PATH_KEY, filePath: FILE_PATH });
		expect(parseDownloadManifest(raw)).toBeUndefined();
	});

	test("writes and reads the artifact identity beside the MP4", async () => {
		mkdirSync(TEST_DIRECTORY, { recursive: true });
		await writeDownloadManifest({
			directory: TEST_DIRECTORY,
			pathKey: PATH_KEY,
			filePath: FILE_PATH,
			sourceSize: 1_000,
			sourceMtimeMs: 1_700_000_000_000,
			quality: "720p-mobile",
			fileName: "Movie.720p-mobile.mp4",
			profileId: "profile-1",
		});

		expect(await readDownloadManifest(TEST_DIRECTORY)).toEqual({
			version: 1,
			pathKey: PATH_KEY,
			filePath: FILE_PATH,
			sourceSize: 1_000,
			sourceMtimeMs: 1_700_000_000_000,
			quality: "720p-mobile",
			fileName: "Movie.720p-mobile.mp4",
			profileId: "profile-1",
		});
	});
});
