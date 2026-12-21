import { describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { write } from "bun";
import sharp from "sharp";

import { serverConfig } from "@/config/server/server.config";

import { imageMaintenanceService } from "./image-maintenance.service";
import { imageOptimizationService } from "./image-optimization.service";
import { invalidateImageVariants } from "./image-variant.cache";

const PINNED_MTIME_MS = 1_700_000_000_000;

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

/** Pins a source file's mtime and returns its expected version segment. */
async function pinSourceMtime(sourcePath: string, mtimeMs: number): Promise<string> {
	await utimes(sourcePath, new Date(mtimeMs), new Date(mtimeMs));

	return `${(await stat(sourcePath)).size}-${mtimeMs}`;
}

describe("image optimization immutable variants", () => {
	it("serves a repeated variant with the same strong validator and bytes from disk", async () => {
		const previousImagesPath = serverConfig.paths.images;
		const testRoot = await mkdtemp(join(tmpdir(), "reelvault-image-warm-"));
		serverConfig.paths.images = testRoot;
		const sourcePath = await seedSource(testRoot, { r: 10, g: 20, b: 30 });
		const sourceVersion = await pinSourceMtime(sourcePath, PINNED_MTIME_MS);

		try {
			const first = await imageOptimizationService.getOptimizedImage(sourcePath, { width: 1000, quality: 60 }, "img-reuse");
			const second = await imageOptimizationService.getOptimizedImage(sourcePath, { width: 1000, quality: 60 }, "img-reuse");

			expect(first.etag).toBe('"1d8a9acc700967115e83a8bdd280f6c9"');
			expect(second.etag).toBe('"1d8a9acc700967115e83a8bdd280f6c9"');
			expect(second.lastModifiedMs).toBe(first.lastModifiedMs);
			expect(await readFile(join(testRoot, ".cache", `img-reuse_1000_0_60_${sourceVersion}.webp`))).toEqual(
				Buffer.from(await second.file.arrayBuffer()),
			);
		} finally {
			invalidateImageVariants("img-reuse");
			serverConfig.paths.images = previousImagesPath;
			await rm(testRoot, { recursive: true, force: true });
		}
	});

	it("serves a new immutable validator when the source is rewritten in place", async () => {
		const previousImagesPath = serverConfig.paths.images;
		const testRoot = await mkdtemp(join(tmpdir(), "reelvault-image-version-"));
		serverConfig.paths.images = testRoot;
		const sourcePath = await seedSource(testRoot, { r: 40, g: 50, b: 60 });
		await pinSourceMtime(sourcePath, PINNED_MTIME_MS);

		try {
			const before = await imageOptimizationService.getOptimizedImage(sourcePath, { width: 1000, quality: 60 }, "img-version");

			await seedSource(testRoot, { r: 70, g: 80, b: 90 });
			await pinSourceMtime(sourcePath, PINNED_MTIME_MS + 1000);
			const after = await imageOptimizationService.getOptimizedImage(sourcePath, { width: 1000, quality: 60 }, "img-version");

			expect(before.etag).toBe('"63df624421651af61f684cc968009b7d"');
			expect(after.etag).toBe('"e2ae80c1f83adab59e422dd74dc76843"');
		} finally {
			invalidateImageVariants("img-version");
			serverConfig.paths.images = previousImagesPath;
			await rm(testRoot, { recursive: true, force: true });
		}
	});

	it("rebuilds a variant after a cache purge instead of serving the deleted file", async () => {
		const previousImagesPath = serverConfig.paths.images;
		const testRoot = await mkdtemp(join(tmpdir(), "reelvault-image-purge-"));
		serverConfig.paths.images = testRoot;
		const sourcePath = await seedSource(testRoot, { r: 70, g: 80, b: 90 });
		const sourceVersion = await pinSourceMtime(sourcePath, PINNED_MTIME_MS);
		const cachePath = join(testRoot, ".cache", `img-purge_1000_0_60_${sourceVersion}.webp`);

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
			serverConfig.paths.images = previousImagesPath;
			await rm(testRoot, { recursive: true, force: true });
		}
	});
});
