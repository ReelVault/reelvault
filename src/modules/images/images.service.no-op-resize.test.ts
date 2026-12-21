import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ImageQuery } from "@reelvault/sdk/common";
import sharp from "sharp";

import { serverConfig } from "@/config/server/server.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { imageRepository } from "@/repositories/images/images.repository";
import { createDirectory, removeTree } from "@/utils/filesystem/directory.utils";
import { deleteFile, fileExists, writeFile } from "@/utils/filesystem/file.utils";

import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { ImagesService } from "./images.service";

const db = useTestDatabase();
const service = new ImagesService();
let testImagesDir: string;
let originalImagesPath: string;

beforeEach(async () => {
	originalImagesPath = serverConfig.paths.images;
	testImagesDir = await mkdtemp(join(tmpdir(), "reelvault-images-noop-test-"));
	serverConfig.paths.images = testImagesDir;
	await createDirectory(join(testImagesDir, "posters"));
});

afterEach(async () => {
	serverConfig.paths.images = originalImagesPath;
	await removeTree(testImagesDir);
});

async function seedWebp(id: string, width: number, height: number): Promise<string> {
	const localPath = join(testImagesDir, "posters", `${id}.webp`);
	await writeFile(
		localPath,
		await sharp({ create: { width, height, channels: 3, background: "#305a5a" } })
			.webp()
			.toBuffer(),
	);
	await db
		.client()
		.insert(schema.images)
		.values({ id, stableKey: `stable-${id}`, localPath, contentType: "image/webp", width, height });

	return localPath;
}

function serviceRecordingOptimizer(): { service: ImagesService; requests: ImageQuery[] } {
	const requests: ImageQuery[] = [];
	const recordingService = new ImagesService({
		findForFileRead: (imageId) => imageRepository.findForFileRead(imageId),
		deleteAndReturn: (imageId) => imageRepository.deleteAndReturn(imageId),
		fileExists,
		deleteFile,
		getOptimizedImage: (_sourcePath, request) => {
			requests.push(request);

			return Promise.resolve({
				file: new Blob([new Uint8Array([9, 9, 9])], { type: "image/webp" }),
				contentType: "image/webp",
				options: { width: 640, height: null, quality: 85 },
			});
		},
	});

	return { service: recordingService, requests };
}

describe("ImagesService no-op resize", () => {
	test("serves unchanged WebP bytes for a width above the source width", async () => {
		const localPath = await seedWebp("image-wide-noop", 1000, 1500);
		const { service: recordingService, requests } = serviceRecordingOptimizer();

		const result = await recordingService.getOptimizedById("image-wide-noop", { width: 1920 });

		expect(new Uint8Array(await result.file.arrayBuffer())).toEqual(new Uint8Array(await readFile(localPath)));
		expect(result.options).toBeNull();
		expect(result.contentType).toBe("image/webp");
		expect(requests).toEqual([]);
	});

	test("serves unchanged WebP bytes for a width equal to the source width", async () => {
		const localPath = await seedWebp("image-exact-noop", 1000, 1500);
		const { service: recordingService, requests } = serviceRecordingOptimizer();

		const result = await recordingService.getOptimizedById("image-exact-noop", { width: 1000 });

		expect(new Uint8Array(await result.file.arrayBuffer())).toEqual(new Uint8Array(await readFile(localPath)));
		expect(result.options).toBeNull();
		expect(requests).toEqual([]);
	});

	test("scales a WebP to 640 pixels when the source is wider", async () => {
		await seedWebp("image-downscale", 1000, 1500);

		const result = await service.getOptimizedById("image-downscale", { width: 640 });

		const metadata = await sharp(await result.file.arrayBuffer()).metadata();
		expect({ width: metadata.width, height: metadata.height, format: metadata.format }).toEqual({
			width: 640,
			height: 960,
			format: "webp",
		});
		expect(result.options).toMatchObject({ width: 640, height: null, quality: 85 });
	});

	test("honors a requested height even when the width meets the source", async () => {
		await seedWebp("image-with-height", 1000, 1500);

		const result = await service.getOptimizedById("image-with-height", { width: 1920, height: 1080 });

		const metadata = await sharp(await result.file.arrayBuffer()).metadata();
		expect({ width: metadata.width, height: metadata.height, format: metadata.format }).toEqual({
			width: 720,
			height: 1080,
			format: "webp",
		});
		expect(result.options).toMatchObject({ width: 1920, height: 1080, quality: 85 });
	});

	test("re-encodes at the requested quality even when the width meets the source", async () => {
		const localPath = await seedWebp("image-with-quality", 1000, 1500);

		const result = await service.getOptimizedById("image-with-quality", { width: 1920, quality: 80 });

		const metadata = await sharp(await result.file.arrayBuffer()).metadata();
		expect({ width: metadata.width, height: metadata.height, format: metadata.format }).toEqual({
			width: 1000,
			height: 1500,
			format: "webp",
		});
		expect(result.options).toMatchObject({ width: 1920, height: null, quality: 75 });
		expect(new Uint8Array(await result.file.arrayBuffer())).not.toEqual(new Uint8Array(await readFile(localPath)));
	});

	test("converts a PNG source to WebP even when the width meets the source", async () => {
		const localPath = join(testImagesDir, "posters", "png-source.png");
		await writeFile(
			localPath,
			await sharp({ create: { width: 1280, height: 720, channels: 3, background: "#305a5a" } })
				.png()
				.toBuffer(),
		);
		await db
			.client()
			.insert(schema.images)
			.values({ id: "image-png-source", stableKey: "stable-image-png-source", localPath, contentType: "image/png" });

		const result = await service.getOptimizedById("image-png-source", { width: 1920 });

		const metadata = await sharp(await result.file.arrayBuffer()).metadata();
		expect({ width: metadata.width, height: metadata.height, format: metadata.format }).toEqual({
			width: 1280,
			height: 720,
			format: "webp",
		});
		expect(result.options).toMatchObject({ width: 1920 });
	});
});
