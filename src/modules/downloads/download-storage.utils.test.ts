import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import {
	computeDownloadPathKey,
	downloadDirectoryForPath,
	listDownloadByPathDirectories,
	listDownloadManifestDirectories,
	parseDownloadManifest,
	readDownloadManifest,
	serializeDownloadManifest,
	writeDownloadManifest,
} from "./download-storage.utils";

const FILE_PATH = "/media/movie.mkv";
const PATH_KEY = "2fbe707d07870b25e4d11c15107542d2cda6e52751f451a5147dd4fb7b820b6f";
const TEST_DIRECTORY = join(serverConfig.paths.downloads, "manifest-test");

const BY_PATH_ROOT = join(serverConfig.paths.downloads, "by-path");
const TEST_BUCKETS = ["00", "aa", "ab", "bb", "cc", "dd"];

afterEach(() => {
	removeTreeSync(TEST_DIRECTORY);
	for (const bucket of TEST_BUCKETS) removeTreeSync(join(BY_PATH_ROOT, bucket));
	removeTreeSync(join(BY_PATH_ROOT, "ee"));
});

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

describe("by-path directory listing", () => {
	const KEY_A = "a".repeat(64);
	const KEY_B = "b".repeat(64);
	const KEY_C = "c".repeat(64);

	function artifactDirectory(bucket: string, key: string, quality: string): string {
		const directory = join(BY_PATH_ROOT, bucket, key, quality);
		mkdirSync(directory, { recursive: true });

		return directory;
	}

	function sortedByDirectory(
		entries: Awaited<ReturnType<typeof listDownloadByPathDirectories>>,
	): Awaited<ReturnType<typeof listDownloadByPathDirectories>> {
		return entries.toSorted((left, right) => left.directory.localeCompare(right.directory));
	}

	test("lists nothing when the by-path tree has no artifacts", async () => {
		expect(await listDownloadByPathDirectories()).toEqual([]);
		expect(await listDownloadManifestDirectories()).toEqual([]);
	});

	test("lists nested artifacts across buckets, keys and qualities", async () => {
		const aaLow = artifactDirectory("aa", KEY_A, "480p-low");
		const aaMobile = artifactDirectory("aa", KEY_A, "720p-mobile");
		const bbMobile = artifactDirectory("bb", KEY_B, "720p-mobile");

		expect(sortedByDirectory(await listDownloadByPathDirectories())).toEqual([
			{ directory: aaLow, bucket: "aa", pathKey: KEY_A, quality: "480p-low" },
			{ directory: aaMobile, bucket: "aa", pathKey: KEY_A, quality: "720p-mobile" },
			{ directory: bbMobile, bucket: "bb", pathKey: KEY_B, quality: "720p-mobile" },
		]);
	});

	test("leaves out a key directory with no quality and an empty bucket", async () => {
		mkdirSync(join(BY_PATH_ROOT, "aa", KEY_A), { recursive: true });
		mkdirSync(join(BY_PATH_ROOT, "00"), { recursive: true });
		mkdirSync(join(BY_PATH_ROOT, "cc", KEY_C), { recursive: true });
		writeFileSync(join(BY_PATH_ROOT, "cc", KEY_C, "stray.txt"), "x");

		expect(await listDownloadByPathDirectories()).toEqual([]);
		expect(await listDownloadManifestDirectories()).toEqual([]);
	});

	test("keeps a mismatched-bucket directory out of the artifact listing", async () => {
		artifactDirectory("ab", KEY_A, "720p-mobile");

		expect(await listDownloadByPathDirectories()).toEqual([]);
	});

	test("lists a mismatched-bucket directory that carries a manifest file", async () => {
		const directory = artifactDirectory("ab", KEY_A, "720p-mobile");
		writeFileSync(join(directory, "manifest.json"), "not json");

		expect(await listDownloadManifestDirectories()).toEqual([directory]);
	});

	test("lists manifest directories whether the manifest parses or not, and skips the absent one", async () => {
		const valid = artifactDirectory("aa", KEY_A, "720p-mobile");
		const corrupt = artifactDirectory("bb", KEY_B, "720p-mobile");
		artifactDirectory("cc", KEY_C, "720p-mobile");
		writeFileSync(join(valid, "manifest.json"), "{}");
		writeFileSync(join(corrupt, "manifest.json"), "not json");

		expect((await listDownloadManifestDirectories()).toSorted()).toEqual([corrupt, valid].toSorted());
	});
});
