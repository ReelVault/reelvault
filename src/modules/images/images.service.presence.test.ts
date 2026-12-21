import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import sharp from "sharp";

import { serverConfig } from "@/config/server/server.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { imageRepository } from "@/repositories/images/images.repository";
import { createDirectory, removeTree } from "@/utils/filesystem/directory.utils";
import { deleteFile, fileExists, writeFile } from "@/utils/filesystem/file.utils";
import { registerStorageHealthPort } from "@/utils/storage/storage-health.ports";

import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { imageOptimizationService } from "./image-optimization.service";
import { ImagesService } from "./images.service";

const db = useTestDatabase();
const service = new ImagesService();
let testImagesDir: string;
let originalImagesPath: string;

beforeEach(async () => {
	originalImagesPath = serverConfig.paths.images;
	testImagesDir = await mkdtemp(join(tmpdir(), "reelvault-images-presence-test-"));
	serverConfig.paths.images = testImagesDir;
	await createDirectory(join(testImagesDir, "posters"));
});

afterEach(async () => {
	serverConfig.paths.images = originalImagesPath;
	registerStorageHealthPort(undefined);
	await removeTree(testImagesDir);
});

// Each test uses its own image id: the repository caches file reads by id for the whole process.
async function seedImage(id: string, localPath: string, contentType: string): Promise<void> {
	await db
		.client()
		.insert(schema.images)
		.values({ id, stableKey: `stable-${id}`, localPath, contentType });
}

function serviceWithProbe(probe: (path: string) => Promise<boolean>): ImagesService {
	return new ImagesService({
		findForFileRead: (imageId) => imageRepository.findForFileRead(imageId),
		deleteAndReturn: (imageId) => imageRepository.deleteAndReturn(imageId),
		fileExists: probe,
		deleteFile,
		getOptimizedImage: (sourcePath, request, imageId, signal) =>
			imageOptimizationService.getOptimizedImage(sourcePath, request, imageId, signal),
	});
}

describe("ImagesService presence probe", () => {
	test("getById returns the handle for a directory-valued row whose bytes cannot be read", async () => {
		const localPath = join(testImagesDir, "posters", "directory.webp");
		await mkdir(localPath);
		await seedImage("image-directory", localPath, "image/webp");

		const result = await service.getById("image-directory");

		expect(result.localPath).toBe(localPath);
		expect(result.contentType).toBe("image/webp");
		await expect(result.file.arrayBuffer()).rejects.toMatchObject({ code: "EISDIR" });
	});

	test("getOptimizedById fails internally for a directory-valued row when resizing is requested", async () => {
		const localPath = join(testImagesDir, "posters", "directory-resize.webp");
		await mkdir(localPath);
		await seedImage("image-directory-resize", localPath, "image/webp");

		await expect(service.getOptimizedById("image-directory-resize", { width: 10 })).rejects.toMatchObject({
			category: "internal",
			code: "internal",
		});
	});

	test("getById refuses an image deleted after its path resolves", async () => {
		const localPath = join(testImagesDir, "posters", "race.webp");
		await writeFile(localPath, new Uint8Array([7, 7]));
		await seedImage("image-race", localPath, "image/webp");
		const racingService = serviceWithProbe(async (path) => {
			await rm(path, { force: true });

			return await fileExists(path);
		});

		await expect(racingService.getById("image-race")).rejects.toMatchObject({ category: "not_found", code: "images.not_found" });
	});

	test("getById raises storage.unavailable when the storage root is degraded", async () => {
		const localPath = join(testImagesDir, "posters", "degraded.webp");
		await writeFile(localPath, new Uint8Array([5]));
		await seedImage("image-degraded", localPath, "image/webp");
		registerStorageHealthPort({
			getRootForPath: (path) => path,
			isRootDegraded: () => true,
			recordFailure: () => undefined,
			recordSuccess: () => undefined,
		});

		await expect(service.getById("image-degraded")).rejects.toMatchObject({ category: "internal", code: "storage.unavailable" });
	});
});

describe("ImagesService presence probe passthrough outcomes", () => {
	test("getOptimizedById passes a zero-byte image file through unchanged", async () => {
		const localPath = join(testImagesDir, "posters", "empty.webp");
		await writeFile(localPath, new Uint8Array([]));
		await seedImage("image-empty", localPath, "image/webp");

		const result = await service.getOptimizedById("image-empty", {});

		expect(result.options).toBeNull();
		expect(result.contentType).toBe("image/webp");
		expect(new Uint8Array(await result.file.arrayBuffer())).toEqual(new Uint8Array([]));
	});

	test("getOptimizedById passes the original file through for an already-aborted signal", async () => {
		const localPath = join(testImagesDir, "posters", "aborted-passthrough.webp");
		await writeFile(localPath, new Uint8Array([1, 2, 3]));
		await seedImage("image-aborted-passthrough", localPath, "image/webp");
		const controller = new AbortController();
		controller.abort();

		const result = await service.getOptimizedById("image-aborted-passthrough", {}, controller.signal);

		expect(result.options).toBeNull();
		expect(new Uint8Array(await result.file.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
	});

	test("getOptimizedById cancels a resized request whose signal is already aborted", async () => {
		const localPath = join(testImagesDir, "posters", "aborted-resize.webp");
		await writeFile(
			localPath,
			await sharp({ create: { width: 4, height: 4, channels: 3, background: "#305a5a" } })
				.webp()
				.toBuffer(),
		);
		await seedImage("image-aborted-resize", localPath, "image/webp");
		const controller = new AbortController();
		controller.abort();

		await expect(service.getOptimizedById("image-aborted-resize", { width: 2 }, controller.signal)).rejects.toMatchObject({
			name: "CancellationError",
		});
	});
});
