import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";

import {
	computeTrickplayPathKey,
	createTrickplayStorageKey,
	parseTrickplayManifest,
	resolveArtifactPath,
	serializeTrickplayManifest,
} from "./trickplay-storage.utils";

const FILE_PATH = "/media/Movies/movie.mkv";
const PATH_KEY = "bf6f1a2faebc629f714a91b7177ce4d848ef66bc03affd5ed7d06402c55b1d28";
const SIDECAR_DIR = "L21lZGlhL01vdmllcy8ucmVlbHZhdWx0LXRyaWNrcGxheQ";

describe("trickplay storage keys", () => {
	test("keys the video by the SHA-256 of its absolute path", () => {
		expect(computeTrickplayPathKey(FILE_PATH)).toBe(PATH_KEY);
	});

	test("names a global artifact under the path key", () => {
		expect(createTrickplayStorageKey("global", FILE_PATH, PATH_KEY, "artifact-1")).toBe(`trickplay/global/bf/${PATH_KEY}/artifact-1`);
	});

	test("names a sidecar artifact inside the hidden directory next to the video", () => {
		expect(createTrickplayStorageKey("sidecar", FILE_PATH, PATH_KEY, "artifact-1")).toBe(`trickplay/sidecar/${SIDECAR_DIR}/artifact-1`);
	});

	test("resolves a global artifact to the path-keyed directory", () => {
		expect(resolveArtifactPath(`trickplay/global/bf/${PATH_KEY}/artifact-1`)).toBe(
			join(serverConfig.paths.artifacts, "trickplay", "bf", PATH_KEY, "artifact-1"),
		);
	});

	test("resolves a sidecar artifact back to the directory next to the video", () => {
		expect(resolveArtifactPath(`trickplay/sidecar/${SIDECAR_DIR}/artifact-1`)).toBe(
			join("/media/Movies", ".reelvault-trickplay", "artifact-1"),
		);
	});

	test("keeps legacy artifact keys readable", () => {
		expect(resolveArtifactPath("legacy-media-file/legacy-artifact")).toBe(
			join(serverConfig.paths.artifacts, "legacy-media-file", "legacy-artifact"),
		);
	});

	test.each([
		["a bucket that is not two hex digits", `trickplay/global/zz/${PATH_KEY}/artifact-1`],
		["a path key that is not a SHA-256 hex digest", "trickplay/global/bf/not-a-hash/artifact-1"],
	])("refuses a global key with %s", (_label, storageKey) => {
		expect(() => resolveArtifactPath(storageKey)).toThrow(
			expect.objectContaining({ category: "internal", code: "artifact.invalid_storage_key" }),
		);
	});

	test("refuses a legacy key that resolves outside the artifacts root", () => {
		expect(() => resolveArtifactPath("../outside/secret.webp")).toThrow(
			expect.objectContaining({ category: "internal", code: "artifact.invalid_storage_key" }),
		);
	});
});

describe("trickplay manifest", () => {
	test("round-trips the artifact identity a fresh database needs", () => {
		const manifest = {
			version: 1 as const,
			pathKey: PATH_KEY,
			filePath: FILE_PATH,
			size: 4_096,
			mtimeMs: 1_700_000_000_000,
			frames: 60,
			sprites: 3,
			artifacts: [{ id: "sprite-1", contentType: "image/webp" as const, storageKey: `trickplay/global/bf/${PATH_KEY}/sprite-1` }],
		};

		expect(parseTrickplayManifest(serializeTrickplayManifest(manifest))).toEqual(manifest);
	});

	test("rejects a manifest from another format version", () => {
		const raw = JSON.stringify({ version: 2, pathKey: PATH_KEY, filePath: FILE_PATH });
		expect(parseTrickplayManifest(raw)).toBeUndefined();
	});
});
