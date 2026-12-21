import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import {
	computeSubtitlePathKey,
	createSubtitleVttLocationResolver,
	parseSubtitleManifest,
	resolveSubtitleDirectory,
	serializeSubtitleManifest,
	subtitleVttLocations,
	subtitleVttPathFor,
} from "./subtitle-storage.utils";

const FILE_PATH = "/media/Movies/movie.mkv";
const PATH_KEY = "bf6f1a2faebc629f714a91b7177ce4d848ef66bc03affd5ed7d06402c55b1d28";

describe("subtitle storage paths", () => {
	test("keys the video by the SHA-256 of its absolute path", () => {
		expect(computeSubtitlePathKey(FILE_PATH)).toBe(PATH_KEY);
	});

	test("groups a global cache under the video's path key", () => {
		expect(resolveSubtitleDirectory("global", FILE_PATH)).toBe(
			join(serverConfig.paths.subtitles, "by-path", PATH_KEY.slice(0, 2), PATH_KEY),
		);
	});

	test("hashes the path once for a global cache and never for a sidecar", () => {
		const realCreateHash = createHash;
		let hashes = 0;
		mockModuleWithRealExports("node:crypto", {
			createHash: (...args: Parameters<typeof createHash>) => {
				hashes += 1;
				return realCreateHash(...args);
			},
		});

		try {
			expect(resolveSubtitleDirectory("sidecar", FILE_PATH)).toBe(join("/media/Movies", ".reelvault-subtitles"));
			// Mutation caught: moving the hash back before the sidecar return makes this 1.
			expect(hashes).toBe(0);

			expect(resolveSubtitleDirectory("global", FILE_PATH)).toBe(
				join(serverConfig.paths.subtitles, "by-path", PATH_KEY.slice(0, 2), PATH_KEY),
			);
			// Mutation caught: dropping the precomputed-key short-circuit makes a keyed call hash again.
			expect(hashes).toBe(1);
			expect(resolveSubtitleDirectory("global", FILE_PATH, serverConfig.paths.subtitles, PATH_KEY)).toBe(
				join(serverConfig.paths.subtitles, "by-path", PATH_KEY.slice(0, 2), PATH_KEY),
			);
			expect(hashes).toBe(1);
		} finally {
			restoreModuleMocks();
		}
	});

	test("places a sidecar cache next to the video", () => {
		expect(subtitleVttPathFor("sidecar", FILE_PATH, "sub-1")).toBe(join("/media/Movies", ".reelvault-subtitles", "sub-1.vtt"));
	});

	test("lists the legacy, path-keyed and sidecar locations of one rendition", () => {
		const locations = subtitleVttLocations("/data/subtitles", FILE_PATH, "sub-1");

		expect(locations.map((location) => location.path)).toEqual([
			"/data/subtitles/sub-1.vtt",
			join("/data/subtitles", "by-path", PATH_KEY.slice(0, 2), PATH_KEY, "sub-1.vtt"),
			join("/media/Movies", ".reelvault-subtitles", "sub-1.vtt"),
		]);
	});

	test("resolves every rendition of one video to the same three locations", () => {
		const resolver = createSubtitleVttLocationResolver("/data/subtitles", FILE_PATH);

		expect(resolver.locationsFor("sub-2")).toEqual({
			locations: [
				{ path: "/data/subtitles/sub-2.vtt", root: "/data/subtitles" },
				{
					path: join("/data/subtitles", "by-path", PATH_KEY.slice(0, 2), PATH_KEY, "sub-2.vtt"),
					root: join("/data/subtitles", "by-path"),
				},
				{ path: join("/media/Movies", ".reelvault-subtitles", "sub-2.vtt"), root: join("/media/Movies", ".reelvault-subtitles") },
			],
			sidecar: { path: join("/media/Movies", ".reelvault-subtitles", "sub-2.vtt"), root: join("/media/Movies", ".reelvault-subtitles") },
		});
	});
});

describe("subtitle cache manifest", () => {
	test("round-trips the stream identity a fresh database needs", () => {
		const manifest = {
			version: 1 as const,
			pathKey: PATH_KEY,
			filePath: FILE_PATH,
			size: 4_096,
			mtimeMs: 1_700_000_000_000,
			renditions: [{ subtitleId: "sub-1", streamIndex: 2, fileName: "sub-1.vtt" }],
		};

		expect(parseSubtitleManifest(serializeSubtitleManifest(manifest))).toEqual(manifest);
	});

	test("rejects a malformed manifest", () => {
		expect(parseSubtitleManifest(JSON.stringify({ version: 1, renditions: "nope" }))).toBeUndefined();
	});

	test.each([
		["a parent directory", "../../../../etc/passwd"],
		["a nested path", "nested/rendition.vtt"],
		["a Windows path", String.raw`nested\rendition.vtt`],
		["a parent segment", "rendition..vtt"],
		["the current directory", "."],
		["the parent directory", ".."],
		["a NUL byte", "rendition\0.vtt"],
	])("rejects a rendition file name with %s", (_label, fileName) => {
		const manifest = {
			version: 1 as const,
			pathKey: PATH_KEY,
			filePath: FILE_PATH,
			size: 4_096,
			mtimeMs: 1_700_000_000_000,
			renditions: [{ subtitleId: "sub-1", streamIndex: 2, fileName }],
		};

		expect(parseSubtitleManifest(serializeSubtitleManifest(manifest))).toBeUndefined();
	});
});
