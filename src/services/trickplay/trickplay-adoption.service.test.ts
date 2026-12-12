import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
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
import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { adoptTrickplayPreviews } from "./trickplay-adoption.service";

const db = useTestDatabase();

let root = "";
let mediaFilePath = "";
let mediaFileId = "";
let pathKey = "";
let manifestDirectory = "";
let size = 0;
let mtimeMs = 0;

beforeEach(async () => {
	mediaArtifactsService.invalidateByteTotals();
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
	manifestDirectory = resolveTrickplayDirectory("sidecar", mediaFilePath, pathKey);
	await mkdir(manifestDirectory, { recursive: true });
});

afterEach(async () => {
	mediaArtifactsService.invalidateByteTotals();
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
