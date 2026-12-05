import { describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { write } from "bun";
import sharp from "sharp";
import { serverConfig } from "@/config/server/server.config";
import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { sourceVersionCache } from "./cache/source-version.cache";
import { imageMaintenanceService } from "./image-maintenance.service";
import { imageOptimizationService } from "./image-optimization.service";
import { invalidateImageVariants } from "./image-variant.cache";

async function seedSource(testRoot: string, color: { r: number; g: number; b: number }): Promise<string> {
	const sourcePath = join(testRoot, "source.png");
	await write(
		sourcePath,
		await sharp({ create: { width: 64, height: 64, channels: 4, background: { ...color, alpha: 1 } } })
			.png()
			.toBuffer(),
	);

	return sourcePath;
}

describe("image optimization immutable variants", () => {
	it("serves a repeated variant with the same strong validator and bytes from disk", async () => {
		const previousImagesPath = serverConfig.paths.images;
		const testRoot = await mkdtemp(join(tmpdir(), "reelvault-image-warm-"));
		serverConfig.paths.images = testRoot;
		const version = stubMethod(sourceVersionCache, "read", () => Promise.resolve("v1"));
		const sourcePath = await seedSource(testRoot, { r: 10, g: 20, b: 30 });

		try {
			const first = await imageOptimizationService.getOptimizedImage(sourcePath, { width: 1000, quality: 60 }, "img-reuse");
			const second = await imageOptimizationService.getOptimizedImage(sourcePath, { width: 1000, quality: 60 }, "img-reuse");

			expect(first.etag).toBe('"5b86d2cb03623235d7358435553ef1ef"');
			expect(second.etag).toBe('"5b86d2cb03623235d7358435553ef1ef"');
			expect(second.lastModifiedMs).toBe(first.lastModifiedMs);
			expect(await readFile(join(testRoot, ".cache", "img-reuse_1000_0_60_v1.webp"))).toEqual(Buffer.from(await second.file.arrayBuffer()));
		} finally {
			invalidateImageVariants("img-reuse");
			version.restore();
			serverConfig.paths.images = previousImagesPath;
			await rm(testRoot, { recursive: true, force: true });
		}
	});

	it("serves a new immutable validator when the source version changes", async () => {
		const previousImagesPath = serverConfig.paths.images;
		const testRoot = await mkdtemp(join(tmpdir(), "reelvault-image-version-"));
		serverConfig.paths.images = testRoot;
		let currentVersion = "v1";
		const version = stubMethod(sourceVersionCache, "read", () => Promise.resolve(currentVersion));
		const sourcePath = await seedSource(testRoot, { r: 40, g: 50, b: 60 });

		try {
			const before = await imageOptimizationService.getOptimizedImage(sourcePath, { width: 1000, quality: 60 }, "img-version");
			currentVersion = "v2";
			const after = await imageOptimizationService.getOptimizedImage(sourcePath, { width: 1000, quality: 60 }, "img-version");

			expect(before.etag).toBe('"77bcbc291d945745194e87873c201f8a"');
			expect(after.etag).toBe('"fae5408afd029679b22bf199a58d48a5"');
		} finally {
			invalidateImageVariants("img-version");
			version.restore();
			serverConfig.paths.images = previousImagesPath;
			await rm(testRoot, { recursive: true, force: true });
		}
	});

	it("rebuilds a variant after a cache purge instead of serving the deleted file", async () => {
		const previousImagesPath = serverConfig.paths.images;
		const testRoot = await mkdtemp(join(tmpdir(), "reelvault-image-purge-"));
		serverConfig.paths.images = testRoot;
		const version = stubMethod(sourceVersionCache, "read", () => Promise.resolve("v1"));
		const sourcePath = await seedSource(testRoot, { r: 70, g: 80, b: 90 });
		const cachePath = join(testRoot, ".cache", "img-purge_1000_0_60_v1.webp");

		try {
			await imageOptimizationService.getOptimizedImage(sourcePath, { width: 1000, quality: 60 }, "img-purge");
			expect(await Bun.file(cachePath).exists()).toBeTrue();

			const purge = await imageMaintenanceService.purgeOptimizedCache();
			expect(purge.removedFiles).toBe(1);
			expect(await Bun.file(cachePath).exists()).toBeFalse();

			const rebuilt = await imageOptimizationService.getOptimizedImage(sourcePath, { width: 1000, quality: 60 }, "img-purge");

			expect(await Bun.file(cachePath).exists()).toBeTrue();
			expect(Buffer.from(await rebuilt.file.arrayBuffer())).toEqual(await readFile(cachePath));
		} finally {
			invalidateImageVariants("img-purge");
			version.restore();
			serverConfig.paths.images = previousImagesPath;
			await rm(testRoot, { recursive: true, force: true });
		}
	});
});
