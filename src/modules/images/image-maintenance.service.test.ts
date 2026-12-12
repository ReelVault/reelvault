import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import sharp from "sharp";
import { IMAGE_MANIFEST_GRACE_MS } from "@/config/definitions/images.definitions";
import { serverConfig } from "@/config/server/server.config";
import { MINUTE } from "@/config/server/server.constants";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { sourceVersionCache } from "@/modules/images/cache/source-version.cache";
import { imageMaintenanceService } from "@/modules/images/image-maintenance.service";
import { clearImageVariantCache, getCachedImageVariant, rememberImageVariant } from "@/modules/images/image-variant.cache";
import { writeImageManifest } from "@/services/images/image-manifest.utils";
import { createDirectory, removeTree } from "@/utils/filesystem/directory.utils";
import { fileExists, writeFile } from "@/utils/filesystem/file.utils";
import { normalizePath } from "@/utils/filesystem/path.utils";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";

/** Large, high-entropy PNG so the WebP produced by the optimizer is always smaller. */
async function createNoisePng(width: number, height: number): Promise<Buffer> {
	const noise = Buffer.alloc(width * height * 3);
	let seed = 1;
	for (let index = 0; index < noise.length; index++) {
		seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
		noise[index] = seed >>> 24;
	}

	return await sharp(noise, { raw: { width, height, channels: 3 } })
		.png({ compressionLevel: 0 })
		.toBuffer();
}

const db = useTestDatabase();
let testImagesDir: string;
let originalImagesPath: string;

beforeEach(async () => {
	originalImagesPath = serverConfig.paths.images;
	testImagesDir = await mkdtemp(join(tmpdir(), "reelvault-image-maintenance-test-"));
	serverConfig.paths.images = testImagesDir;

	await createDirectory(join(testImagesDir, "posters"));
	await createDirectory(join(testImagesDir, ".tmp"));
	await createDirectory(join(testImagesDir, ".cache"));
});

afterEach(async () => {
	clearImageVariantCache();
	serverConfig.paths.images = originalImagesPath;
	await removeTree(testImagesDir);
});

describe("ImageMaintenanceService purge", () => {
	test("purgeOrphanedImages deletes unreferenced image files and old tmp files", async () => {
		const validPath = join(testImagesDir, "posters", "valid.webp");
		const orphanPath = join(testImagesDir, "posters", "orphan.webp");
		const oldTmpPath = join(testImagesDir, ".tmp", "stale.tmp");

		await writeFile(validPath, new Uint8Array([1, 2, 3]));
		await writeFile(orphanPath, new Uint8Array([4, 5, 6]));
		await writeFile(oldTmpPath, new Uint8Array([7, 8, 9]));
		await db
			.client()
			.insert(schema.images)
			.values({
				id: "img-valid-1",
				stableKey: "stable-valid",
				localPath: normalizePath(validPath),
				contentType: "image/webp",
			});

		const result = await imageMaintenanceService.purgeOrphanedImages({ minAgeMs: 0 });

		expect(result.deletedCount).toBe(2);
		expect(await fileExists(validPath)).toBe(true);
		expect(await fileExists(orphanPath)).toBe(false);
		expect(await fileExists(oldTmpPath)).toBe(false);
	});

	test("keeps and reports files named in a valid manifest during the adoption grace period", async () => {
		const protectedPath = join(testImagesDir, "posters", "manifest.webp");
		await writeFile(protectedPath, new Uint8Array([1, 2, 3]));
		await writeImageManifest(testImagesDir, {
			version: 1,
			ownerStableKey: "owner-key",
			entries: [
				{
					imageType: "poster",
					stableKey: "v1:local:manifest",
					sourceHash: "manifest-hash",
					localPath: normalizePath(protectedPath),
					contentType: "image/webp",
					width: 320,
					height: 240,
					fileSize: 3,
				},
			],
		});

		const result = await imageMaintenanceService.purgeOrphanedImages({ minAgeMs: 0 });

		expect(result.manifestCandidates).toEqual([protectedPath]);
		expect(result.orphanCandidates).toEqual([]);
		expect(await fileExists(protectedPath)).toBe(true);
	});

	test("a dry run lists orphan candidates without deleting them", async () => {
		const orphanPath = join(testImagesDir, "posters", "dry-run-orphan.webp");
		await writeFile(orphanPath, new Uint8Array([4, 5, 6]));

		const result = await imageMaintenanceService.purgeOrphanedImages({ minAgeMs: 0, dryRun: true });

		expect(result.orphanCandidates).toEqual([orphanPath]);
		expect(result.deletedCount).toBe(0);
		expect(await fileExists(orphanPath)).toBe(true);
	});

	test("a manifest-named file becomes purgeable after the adoption grace period", async () => {
		const protectedPath = join(testImagesDir, "posters", "expired.webp");
		await writeFile(protectedPath, new Uint8Array([7, 8, 9]));
		await writeImageManifest(testImagesDir, {
			version: 1,
			ownerStableKey: "owner-key",
			entries: [
				{
					imageType: "poster",
					stableKey: "v1:local:expired",
					sourceHash: "expired-hash",
					localPath: normalizePath(protectedPath),
					contentType: "image/webp",
					width: 320,
					height: 240,
					fileSize: 3,
				},
			],
		});
		const expired = new Date(Date.now() - IMAGE_MANIFEST_GRACE_MS - MINUTE);
		await utimes(protectedPath, expired, expired);

		const result = await imageMaintenanceService.purgeOrphanedImages({ minAgeMs: 0 });

		expect(result.manifestCandidates).toEqual([]);
		expect(result.orphanCandidates).toEqual([protectedPath]);
		expect(await fileExists(protectedPath)).toBe(false);
	});
});

describe("ImageMaintenanceService purge of cache files", () => {
	test("keeps a cache file whose image is still registered", async () => {
		const cachePath = join(testImagesDir, ".cache", "img-registered_384_0_60_v1.webp");
		await writeFile(cachePath, new Uint8Array([1, 2, 3]));
		await db
			.client()
			.insert(schema.images)
			.values({
				id: "img-registered",
				stableKey: "stable-registered-cache",
				localPath: normalizePath(join(testImagesDir, "posters", "registered.webp")),
				contentType: "image/webp",
			});

		const result = await imageMaintenanceService.purgeOrphanedImages({ minAgeMs: 0 });

		expect(result.deletedCount).toBe(0);
		expect(result.orphanCandidates).toEqual([]);
		expect(await fileExists(cachePath)).toBe(true);
	});

	test("keeps a source-derived cache file with no registered image id", async () => {
		const cachePath = join(testImagesDir, ".cache", "src_deadbeefcafe_384_0_60_v1.webp");
		await writeFile(cachePath, new Uint8Array([1, 2, 3]));

		const result = await imageMaintenanceService.purgeOrphanedImages({ minAgeMs: 0 });

		expect(result.deletedCount).toBe(0);
		expect(result.orphanCandidates).toEqual([]);
		expect(await fileExists(cachePath)).toBe(true);
	});

	test("purgeOrphanedImages drops the descriptor of an orphaned cache file", async () => {
		const cachePath = join(testImagesDir, ".cache", "img-orphan_384_0_60_v1.webp");
		await writeFile(cachePath, new Uint8Array([1, 2, 3]));
		rememberImageVariant(basename(cachePath), cachePath, "image/webp");

		const result = await imageMaintenanceService.purgeOrphanedImages({ minAgeMs: 0 });

		expect(result.deletedCount).toBe(1);
		expect(await fileExists(cachePath)).toBe(false);
		expect(getCachedImageVariant(basename(cachePath))).toBeUndefined();
	});
});

describe("ImageMaintenanceService optimization", () => {
	test("reoptimizing a source in place invalidates its cached version stamp", async () => {
		const sourcePath = join(testImagesDir, "posters", "reoptimize.png");
		await writeFile(sourcePath, await createNoisePng(256, 256));
		await db.client().insert(schema.images).values({
			id: "img-1",
			stableKey: "stable-reoptimize",
			localPath: sourcePath,
			contentType: "image/png",
			width: 256,
			height: 256,
		});

		const versionBefore = await sourceVersionCache.read(sourcePath);

		const outcome = await imageMaintenanceService.optimizeImageById("img-1");
		expect(outcome).toBe("reoptimized");

		const rewritten = await stat(sourcePath);
		expect(versionBefore).not.toBe(`${rewritten.size}:${Math.floor(rewritten.mtimeMs)}`);
		expect(await sourceVersionCache.read(sourcePath)).toBe(`${rewritten.size}:${Math.floor(rewritten.mtimeMs)}`);
	});

	test("keeps an orphan younger than the default minimum age", async () => {
		const orphanPath = join(testImagesDir, "posters", "young-orphan.webp");
		await writeFile(orphanPath, new Uint8Array([1]));
		const nineMinutesAgo = new Date(Date.now() - 9 * MINUTE);
		await utimes(orphanPath, nineMinutesAgo, nineMinutesAgo);

		const result = await imageMaintenanceService.purgeOrphanedImages();

		expect(result.deletedCount).toBe(0);
		expect(await fileExists(orphanPath)).toBe(true);
	});

	test("scales a near-square image to fit instead of cropping it", async () => {
		const sourcePath = join(testImagesDir, "posters", "near-square.png");
		await writeFile(sourcePath, await createNoisePng(2_100, 2_000));
		await db.client().insert(schema.images).values({
			id: "img-near-square",
			stableKey: "stable-near-square",
			localPath: sourcePath,
			contentType: "image/png",
			width: 2_100,
			height: 2_000,
		});

		expect(await imageMaintenanceService.optimizeImageById("img-near-square")).toBe("reoptimized");

		const metadata = await sharp(await Bun.file(sourcePath).arrayBuffer()).metadata();
		expect(metadata.width).toBe(1920);
		expect(metadata.height).toBe(1829);
	});
});
