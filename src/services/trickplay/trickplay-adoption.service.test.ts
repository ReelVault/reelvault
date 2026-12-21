import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import { eq } from "drizzle-orm";

import { serverConfig } from "@/config/server/server.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import {
	computeTrickplayPathKey,
	createTrickplayStorageKey,
	resolveArtifactPath,
	resolveTrickplayDirectory,
	serializeTrickplayManifest,
	type TrickplayManifestArtifact,
	trickplayManifestFileName,
} from "@/modules/trickplay/trickplay-storage.utils";
import { mediaArtifactsService } from "@/services/artifacts/media-artifacts.service";
import { getFileStats } from "@/utils/filesystem/file.utils";
import { getStorageHealthPort, registerStorageHealthPort } from "@/utils/storage/storage-health.ports";

import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import {
	adoptTrickplayPreviews,
	hasOwnTrickplayManifest,
	readTrickplayManifest,
	removeTrickplayManifest,
} from "./trickplay-adoption.service";

const db = useTestDatabase();

let root = "";
let mediaFilePath = "";
let mediaFileId = "";
let pathKey = "";
let manifestDirectory = "";
let size = 0;
let mtimeMs = 0;

beforeEach(async () => {
	await mediaArtifactsService.invalidateByteTotals();
	root = await mkdtemp(join(tmpdir(), "rv-trickplay-adoption-"));
	const libraryRoot = join(root, "library");
	await mkdir(libraryRoot, { recursive: true });
	mediaFilePath = join(libraryRoot, "movie.mkv");
	await writeFile(mediaFilePath, "video-bytes");
	const stats = await getFileStats(mediaFilePath);
	if (!stats) throw new Error("Expected the fixture video to exist");
	size = stats.size;
	mtimeMs = stats.mtimeMs;
	pathKey = computeTrickplayPathKey(mediaFilePath);
	mediaFileId = await insertMovieMediaFile(db.client(), mediaFilePath, "trickplay-adoption");
	const [mediaFile] = await db
		.client()
		.select({ libraryId: schema.mediaFiles.libraryId })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.id, mediaFileId));
	if (!mediaFile) throw new Error("Expected a media file row");
	await db.client().insert(schema.libraryPaths).values({ libraryId: mediaFile.libraryId, stableKey: "adoption-root", path: libraryRoot });
	manifestDirectory = resolveTrickplayDirectory("sidecar", mediaFilePath, pathKey);
	await mkdir(manifestDirectory, { recursive: true });
});

afterEach(async () => {
	await mediaArtifactsService.invalidateByteTotals();
	await rm(root, { recursive: true, force: true });
});

async function writeManifest(artifacts: TrickplayManifestArtifact[]): Promise<void> {
	await writeFile(
		join(manifestDirectory, trickplayManifestFileName(pathKey)),
		serializeTrickplayManifest({
			version: 1,
			pathKey,
			filePath: mediaFilePath,
			size,
			mtimeMs,
			frames: 2,
			sprites: 1,
			artifacts,
		}),
	);
}

function adoptPreviews() {
	return adoptTrickplayPreviews({ mediaFileId, filePath: mediaFilePath, size, mtimeMs, pathKey });
}

async function storedArtifacts() {
	return await db.client().select().from(schema.mediaArtifacts);
}

async function writeSpriteArtifact(id: string): Promise<TrickplayManifestArtifact> {
	const storageKey = createTrickplayStorageKey("sidecar", mediaFilePath, pathKey, id);
	await writeFile(resolveArtifactPath(storageKey), "sprite-bytes");

	return { id, contentType: "image/webp", storageKey };
}

function missingSpriteArtifact(id: string): TrickplayManifestArtifact {
	return { id, contentType: "image/webp", storageKey: createTrickplayStorageKey("sidecar", mediaFilePath, pathKey, id) };
}

/** A symlink whose target stays inside the manifest directory, so confinement passes but the lexical path differs from the real path. */
async function writeConfinedSymlinkArtifact(id: string, targetName: string): Promise<TrickplayManifestArtifact> {
	const storageKey = createTrickplayStorageKey("sidecar", mediaFilePath, pathKey, id);
	await writeFile(join(manifestDirectory, targetName), "sprite-bytes");
	await symlink(join(manifestDirectory, targetName), resolveArtifactPath(storageKey));

	return { id, contentType: "image/webp", storageKey };
}

/** Runs `run` with the given lexical paths reading as degraded storage, so their bounded stats fail fast with storage.unavailable. */
async function withDegradedPaths<T>(degradedPaths: readonly string[], run: () => Promise<T>): Promise<T> {
	const previousPort = getStorageHealthPort();
	const degraded = new Set(degradedPaths);
	registerStorageHealthPort({
		getRootForPath: (path) => (degraded.has(path) ? `${path}-missing-root` : path),
		isRootDegraded: (path) => degraded.has(path),
		recordFailure: () => undefined,
		recordSuccess: () => undefined,
	});
	try {
		return await run();
	} finally {
		registerStorageHealthPort(previousPort);
	}
}

/** Adoption with the given lexical paths reading as degraded storage, so their budget stats fail with storage.unavailable. */
async function adoptWithDegradedPaths(degradedPaths: readonly string[]) {
	const previousPort = getStorageHealthPort();
	const degraded = new Set(degradedPaths);
	registerStorageHealthPort({
		getRootForPath: (path) => (degraded.has(path) ? `${path}-missing-root` : path),
		isRootDegraded: (path) => degraded.has(path),
		recordFailure: () => undefined,
		recordSuccess: () => undefined,
	});
	try {
		return await adoptPreviews();
	} finally {
		registerStorageHealthPort(previousPort);
	}
}

describe("trickplay manifest adoption", () => {
	test("does not adopt a sidecar key that names a file outside the manifest directory", async () => {
		const outsideDirectory = join(root, "outside");
		await mkdir(outsideDirectory, { recursive: true });
		await writeFile(join(outsideDirectory, "secret.webp"), "outside-bytes");
		const storageKey = `trickplay/sidecar/${Buffer.from(outsideDirectory).toString("base64url")}/secret.webp`;
		await writeManifest([{ id: "sprite-1", contentType: "image/webp", storageKey }]);

		expect(await adoptPreviews()).toBeUndefined();
		expect(await storedArtifacts()).toEqual([]);
	});

	test("does not adopt a legacy key that resolves outside the artifacts root", async () => {
		const outsidePath = join(root, "outside", "secret.webp");
		await mkdir(dirname(outsidePath), { recursive: true });
		await writeFile(outsidePath, "outside-bytes");
		await writeManifest([{ id: "sprite-1", contentType: "image/webp", storageKey: relative(serverConfig.paths.artifacts, outsidePath) }]);

		expect(await adoptPreviews()).toBeUndefined();
		expect(await storedArtifacts()).toEqual([]);
	});

	test("does not adopt a manifest whose artifact is a symlink to a file outside its directory", async () => {
		const outsideDirectory = join(root, "outside");
		await mkdir(outsideDirectory, { recursive: true });
		const outsideFile = join(outsideDirectory, "secret.webp");
		await writeFile(outsideFile, "outside-bytes");
		const storageKey = createTrickplayStorageKey("sidecar", mediaFilePath, pathKey, "sprite-1");
		await symlink(outsideFile, resolveArtifactPath(storageKey));
		await writeManifest([{ id: "sprite-1", contentType: "image/webp", storageKey }]);

		expect(await adoptPreviews()).toBeUndefined();
		expect(await storedArtifacts()).toEqual([]);
	});

	test("does not adopt a manifest whose artifact file is missing", async () => {
		const storageKey = createTrickplayStorageKey("sidecar", mediaFilePath, pathKey, "sprite-1");
		await writeManifest([{ id: "sprite-1", contentType: "image/webp", storageKey }]);

		expect(await adoptPreviews()).toBeUndefined();
		expect(await storedArtifacts()).toEqual([]);
	});

	test("does not adopt any artifact when one escapes beside a valid one", async () => {
		const validKey = createTrickplayStorageKey("sidecar", mediaFilePath, pathKey, "sprite-1");
		await writeFile(resolveArtifactPath(validKey), "sprite-bytes");
		const outsideDirectory = join(root, "outside");
		await mkdir(outsideDirectory, { recursive: true });
		const outsideFile = join(outsideDirectory, "secret.webp");
		await writeFile(outsideFile, "outside-bytes");
		const escapedKey = createTrickplayStorageKey("sidecar", mediaFilePath, pathKey, "sprite-2");
		await symlink(outsideFile, resolveArtifactPath(escapedKey));
		await writeManifest([
			{ id: "sprite-1", contentType: "image/webp", storageKey: validKey },
			{ id: "sprite-2", contentType: "image/webp", storageKey: escapedKey },
		]);

		expect(await adoptPreviews()).toBeUndefined();
		expect(await storedArtifacts()).toEqual([]);
	});

	test("adopts and serves a manifest whose blobs stay inside its directory", async () => {
		const storageKey = createTrickplayStorageKey("sidecar", mediaFilePath, pathKey, "sprite-1");
		await writeFile(resolveArtifactPath(storageKey), "sprite-bytes");
		await writeManifest([{ id: "sprite-1", contentType: "image/webp", storageKey }]);

		expect(await adoptPreviews()).toEqual({ frames: 2, sprites: 1 });

		const rows = await storedArtifacts();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			id: "sprite-1",
			mediaFileId,
			pluginId: "core",
			kind: "trickplay",
			contentType: "image/webp",
		});
		const served = await mediaArtifactsService.findFile(mediaFileId, "sprite-1");
		expect(await served?.file.text()).toBe("sprite-bytes");
	});
});

describe("trickplay manifest adoption with failing entries", () => {
	test("does not adopt any artifact when the first manifest entry is missing beside a valid one", async () => {
		await writeManifest([missingSpriteArtifact("sprite-1"), await writeSpriteArtifact("sprite-2")]);

		expect(await adoptPreviews()).toBeUndefined();
		expect(await storedArtifacts()).toEqual([]);
	});

	test("does not adopt any artifact when a middle manifest entry is missing", async () => {
		await writeManifest([await writeSpriteArtifact("sprite-1"), missingSpriteArtifact("sprite-2"), await writeSpriteArtifact("sprite-3")]);

		expect(await adoptPreviews()).toBeUndefined();
		expect(await storedArtifacts()).toEqual([]);
	});

	test("does not adopt a manifest with no artifacts", async () => {
		await writeManifest([]);

		expect(await adoptPreviews()).toBeUndefined();
		expect(await storedArtifacts()).toEqual([]);
	});

	test("does not adopt any artifact when the first manifest entry has an invalid storage key beside a valid one", async () => {
		const outsidePath = join(root, "outside", "secret.webp");
		await mkdir(dirname(outsidePath), { recursive: true });
		await writeFile(outsidePath, "outside-bytes");
		await writeManifest([
			{ id: "sprite-1", contentType: "image/webp", storageKey: relative(serverConfig.paths.artifacts, outsidePath) },
			await writeSpriteArtifact("sprite-2"),
		]);

		expect(await adoptPreviews()).toBeUndefined();
		expect(await storedArtifacts()).toEqual([]);
	});

	test("does not adopt any artifact when a middle manifest entry has an invalid storage key", async () => {
		const outsidePath = join(root, "outside", "secret.webp");
		await mkdir(dirname(outsidePath), { recursive: true });
		await writeFile(outsidePath, "outside-bytes");
		await writeManifest([
			await writeSpriteArtifact("sprite-1"),
			{ id: "sprite-2", contentType: "image/webp", storageKey: relative(serverConfig.paths.artifacts, outsidePath) },
			await writeSpriteArtifact("sprite-3"),
		]);

		expect(await adoptPreviews()).toBeUndefined();
		expect(await storedArtifacts()).toEqual([]);
	});

	test("adopts every artifact of a reordered manifest", async () => {
		await writeManifest([
			await writeSpriteArtifact("sprite-3"),
			await writeSpriteArtifact("sprite-1"),
			await writeSpriteArtifact("sprite-2"),
		]);

		expect(await adoptPreviews()).toEqual({ frames: 2, sprites: 1 });

		const rows = await storedArtifacts();
		expect(rows.map((row) => row.id).toSorted()).toEqual(["sprite-1", "sprite-2", "sprite-3"]);
	});
});

describe("trickplay adoption budget storage failures", () => {
	test("reports deg-a as unavailable when deg-a precedes deg-b in the manifest", async () => {
		const first = await writeConfinedSymlinkArtifact("deg-a", "real-a.webp");
		const second = await writeConfinedSymlinkArtifact("deg-b", "real-b.webp");
		await writeManifest([first, second]);

		await expect(
			adoptWithDegradedPaths([resolveArtifactPath(first.storageKey), resolveArtifactPath(second.storageKey)]),
		).rejects.toMatchObject({ category: "internal", code: "storage.unavailable", params: { root: "deg-a-missing-root" } });
		expect(await storedArtifacts()).toEqual([]);
	});

	test("reports deg-b as unavailable when deg-b precedes deg-a in the manifest", async () => {
		const first = await writeConfinedSymlinkArtifact("deg-a", "real-a.webp");
		const second = await writeConfinedSymlinkArtifact("deg-b", "real-b.webp");
		await writeManifest([second, first]);

		await expect(
			adoptWithDegradedPaths([resolveArtifactPath(second.storageKey), resolveArtifactPath(first.storageKey)]),
		).rejects.toMatchObject({ category: "internal", code: "storage.unavailable", params: { root: "deg-b-missing-root" } });
		expect(await storedArtifacts()).toEqual([]);
	});

	test("reports deg-b as unavailable when a valid artifact precedes it in the manifest", async () => {
		const valid = await writeSpriteArtifact("sprite-1");
		const degraded = await writeConfinedSymlinkArtifact("deg-b", "real-b.webp");
		await writeManifest([valid, degraded]);

		await expect(adoptWithDegradedPaths([resolveArtifactPath(degraded.storageKey)])).rejects.toMatchObject({
			category: "internal",
			code: "storage.unavailable",
			params: { root: "deg-b-missing-root" },
		});
		expect(await storedArtifacts()).toEqual([]);
	});
});

describe("trickplay manifest reads on unavailable storage", () => {
	test("a manifest on unavailable storage reports storage.unavailable instead of waiting on the mount", async () => {
		await writeManifest([await writeSpriteArtifact("sprite-1")]);
		const manifestPath = join(manifestDirectory, trickplayManifestFileName(pathKey));

		await expect(withDegradedPaths([manifestPath], () => readTrickplayManifest(manifestDirectory, pathKey))).rejects.toMatchObject({
			category: "internal",
			code: "storage.unavailable",
		});
		await expect(withDegradedPaths([manifestPath], () => hasOwnTrickplayManifest(manifestDirectory, pathKey))).rejects.toMatchObject({
			category: "internal",
			code: "storage.unavailable",
		});
	});

	test("removing a manifest on unavailable storage reports storage.unavailable instead of waiting on the mount", async () => {
		await writeManifest([await writeSpriteArtifact("sprite-1")]);
		const manifestPath = join(manifestDirectory, trickplayManifestFileName(pathKey));
		// The degraded probe runs the real removal, so the read-only directory makes it fail
		// the way a dead mount would: the caller hears storage.unavailable and the file stays.
		await chmod(manifestDirectory, 0o555);
		try {
			await expect(withDegradedPaths([manifestPath], () => removeTrickplayManifest(manifestDirectory, pathKey))).rejects.toMatchObject({
				category: "internal",
				code: "storage.unavailable",
			});
			expect(await Bun.file(manifestPath).exists()).toBe(true);
		} finally {
			await chmod(manifestDirectory, 0o755);
		}
	});
});
