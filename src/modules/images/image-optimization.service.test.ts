import { describe, expect, it, spyOn } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { write } from "bun";
import sharp from "sharp";

import { serverConfig } from "@/config/server/server.config";
import { PromiseTimeoutError } from "@/utils/async/promise.utils";
import { boundedFileExists } from "@/utils/filesystem/file.utils";
import { getStorageHealthPort, registerStorageHealthPort } from "@/utils/storage/storage-health.ports";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { imageOptimizationService } from "./image-optimization.service";
import { forgetImageVariant, getCachedImageVariant, invalidateImageVariants } from "./image-variant.cache";

const PINNED_MTIME_MS = 1_700_000_000_000;

/** Pins a source file's mtime so its version segment is a known literal. */
async function pinSourceMtime(sourcePath: string, mtimeMs: number): Promise<string> {
	await utimes(sourcePath, new Date(mtimeMs), new Date(mtimeMs));

	return `${(await stat(sourcePath)).size}-${mtimeMs}`;
}

describe("ImageOptimizationService", () => {
	it("caps API dimensions at 1920 pixels", async () => {
		const sourcePath = join(tmpdir(), `reelvault-image-optimization-${crypto.randomUUID()}.png`);

		const engine = sharp({
			create: {
				width: 3840,
				height: 2160,
				channels: 4,
				background: { r: 24, g: 48, b: 72, alpha: 1 },
			},
		});
		const source = await engine.png().toBuffer();

		await write(sourcePath, source);
		try {
			const result = await imageOptimizationService.getOptimizedImage(sourcePath, {
				width: 3840,
				height: 3840,
				quality: 85,
			});
			const metadata = await sharp(await result.file.arrayBuffer()).metadata();

			expect(result.options.width).toBe(1920);
			expect(result.options.height).toBe(1920);
			expect(metadata.width).toBe(1920);
			expect(metadata.height).toBe(1080);
		} finally {
			await rm(sourcePath, { force: true });
		}
	});

	it("rejects with a cancellation error when the request is already aborted", async () => {
		const sourcePath = join(tmpdir(), `reelvault-image-optimization-${crypto.randomUUID()}.png`);

		const engine = sharp({
			create: { width: 320, height: 240, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } },
		});
		const source = await engine.png().toBuffer();

		await write(sourcePath, source);
		try {
			const controller = new AbortController();
			controller.abort();
			await expect(
				imageOptimizationService.getOptimizedImage(sourcePath, { width: 160 }, undefined, controller.signal),
			).rejects.toMatchObject({ name: "CancellationError" });
		} finally {
			await rm(sourcePath, { force: true });
		}
	});

	it("stores variants under .cache with a filesystem-safe source version", async () => {
		const previousImagesPath = serverConfig.paths.images;
		const testRoot = await mkdtemp(join(tmpdir(), "reelvault-image-cache-key-"));
		serverConfig.paths.images = testRoot;
		const sourcePath = join(testRoot, "source.png");
		const source = await sharp({
			create: { width: 64, height: 64, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } },
		})
			.png()
			.toBuffer();
		await write(sourcePath, source);
		const sourceVersion = await pinSourceMtime(sourcePath, PINNED_MTIME_MS);

		try {
			await imageOptimizationService.getOptimizedImage(sourcePath, { width: 1000, height: 256, quality: 85 }, "img-42");

			expect(await readdir(join(testRoot, ".cache"))).toEqual([`img-42_1000_256_85_${sourceVersion}.webp`]);
		} finally {
			serverConfig.paths.images = previousImagesPath;
			await rm(testRoot, { recursive: true, force: true });
		}
	});
});

describe("ImageOptimizationService shared variant load", () => {
	it("one caller's disconnect does not fail a concurrent request for the same cold variant", async () => {
		const fixture = await seedVariantProbeFixture("img-shared-abort");
		let capturedSignal: AbortSignal | undefined;
		let markEntered: () => void = () => undefined;
		const entered = new Promise<void>((resolve) => {
			markEntered = resolve;
		});
		let releaseEncode: (() => void) | undefined;
		mockModuleWithRealExports("@/integrations/sharp/sharp.actions", {
			optimizeImage: async (_input: string, _options: unknown, signal?: AbortSignal) => {
				capturedSignal = signal;
				markEntered();
				// Like the real encode, an aborted signal ends the run instead of producing a variant.
				await new Promise<void>((resolve, reject) => {
					releaseEncode = resolve;
					signal?.addEventListener("abort", () => reject(new Error("encode aborted")), { once: true });
				});

				return Buffer.from("shared-variant-bytes");
			},
		});

		try {
			const firstCaller = new AbortController();
			const firstRead = imageOptimizationService.getOptimizedImage(
				fixture.sourcePath,
				{ width: 32, quality: 60 },
				"img-shared-abort",
				firstCaller.signal,
			);
			const secondRead = imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 32, quality: 60 }, "img-shared-abort");

			await entered;
			// The second caller joins the in-flight encode while it is gated on the
			// stub; yield so its source stat lands before the abort below.
			await new Promise<void>((resolve) => {
				setTimeout(() => resolve(), 0);
			});
			firstCaller.abort();
			releaseEncode?.();
			const first = await firstRead;
			const second = await secondRead;

			expect(new TextDecoder().decode(await second.file.arrayBuffer())).toBe("shared-variant-bytes");
			expect(new TextDecoder().decode(await first.file.arrayBuffer())).toBe("shared-variant-bytes");
			expect(capturedSignal).toBeUndefined();
		} finally {
			restoreModuleMocks();
			await restoreVariantProbeFixture(fixture, "img-shared-abort");
		}
	});
});

interface VariantProbeFixture {
	readonly previousImagesPath: string;
	readonly testRoot: string;
	readonly sourcePath: string;
	readonly cachePath: string;
	readonly sourceVersion: string;
}

async function seedVariantProbeFixture(imageId: string): Promise<VariantProbeFixture> {
	const previousImagesPath = serverConfig.paths.images;
	const testRoot = await mkdtemp(join(tmpdir(), "reelvault-image-probe-"));
	serverConfig.paths.images = testRoot;
	const sourcePath = join(testRoot, "source.png");
	const source = await sharp({
		create: { width: 64, height: 64, channels: 4, background: { r: 12, g: 34, b: 56, alpha: 1 } },
	})
		.png()
		.toBuffer();
	await write(sourcePath, source);
	const sourceVersion = await pinSourceMtime(sourcePath, PINNED_MTIME_MS);

	return {
		previousImagesPath,
		testRoot,
		sourcePath,
		cachePath: join(testRoot, ".cache", `${imageId}_32_0_60_${sourceVersion}.webp`),
		sourceVersion,
	};
}

async function restoreVariantProbeFixture(fixture: VariantProbeFixture, imageId: string): Promise<void> {
	invalidateImageVariants(imageId);
	serverConfig.paths.images = fixture.previousImagesPath;
	await rm(fixture.testRoot, { recursive: true, force: true });
}

async function writeCachedVariant(fixture: VariantProbeFixture, bytes: string): Promise<void> {
	await mkdir(join(fixture.testRoot, ".cache"), { recursive: true });
	await write(fixture.cachePath, bytes);
}

describe("ImageOptimizationService bounded cache probe", () => {
	it("serves the on-disk variant bytes on a cold descriptor cache", async () => {
		const fixture = await seedVariantProbeFixture("img-probe-present");
		await writeCachedVariant(fixture, "cached-variant-bytes");

		try {
			const result = await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 32, quality: 60 }, "img-probe-present");

			expect(new TextDecoder().decode(await result.file.arrayBuffer())).toBe("cached-variant-bytes");
			expect(result.options.width).toBe(32);
			expect(result.contentType).toBe("image/webp");
		} finally {
			await restoreVariantProbeFixture(fixture, "img-probe-present");
		}
	});

	it("encodes and stores a variant when the cache file is absent", async () => {
		const fixture = await seedVariantProbeFixture("img-probe-absent");

		try {
			const result = await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 32, quality: 60 }, "img-probe-absent");
			const bytes = Buffer.from(await result.file.arrayBuffer());
			const metadata = await sharp(bytes).metadata();

			expect(metadata.format).toBe("webp");
			expect(metadata.width).toBe(32);
			expect(await readFile(fixture.cachePath)).toEqual(bytes);
		} finally {
			await restoreVariantProbeFixture(fixture, "img-probe-absent");
		}
	});

	it("refuses a cached variant while the images root is degraded", async () => {
		const fixture = await seedVariantProbeFixture("img-probe-degraded");
		await writeCachedVariant(fixture, "cached-variant-bytes");
		const previousPort = getStorageHealthPort();
		registerStorageHealthPort({
			getRootForPath: () => fixture.testRoot,
			isRootDegraded: () => true,
			recordFailure: () => undefined,
			recordSuccess: () => undefined,
		});

		try {
			await expect(
				imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 32, quality: 60 }, "img-probe-degraded"),
			).rejects.toMatchObject({ category: "internal", code: "storage.unavailable" });
		} finally {
			registerStorageHealthPort(previousPort);
			await restoreVariantProbeFixture(fixture, "img-probe-degraded");
		}
	});

	it("re-encodes a variant whose existence probe times out", async () => {
		const fixture = await seedVariantProbeFixture("img-probe-timeout");
		await writeCachedVariant(fixture, "stale-variant-bytes");
		const filePrototype: ReturnType<typeof Bun.file> = Object.getPrototypeOf(Bun.file(fixture.cachePath));
		const existsSpy = spyOn(filePrototype, "exists");
		existsSpy.mockImplementation(() => Promise.reject(new PromiseTimeoutError("exists timed out")));

		try {
			const result = await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 32, quality: 60 }, "img-probe-timeout");
			const bytes = Buffer.from(await result.file.arrayBuffer());
			const metadata = await sharp(bytes).metadata();

			expect(metadata.format).toBe("webp");
			expect(metadata.width).toBe(32);
			expect(await readFile(fixture.cachePath)).toEqual(bytes);
		} finally {
			existsSpy.mockRestore();
			await restoreVariantProbeFixture(fixture, "img-probe-timeout");
		}
	});
});

interface CascadeFixture {
	readonly previousImagesPath: string;
	readonly testRoot: string;
	readonly sourcePath: string;
	readonly cacheDir: string;
	readonly sourceVersion: string;
}

async function seedCascadeFixture(): Promise<CascadeFixture> {
	const previousImagesPath = serverConfig.paths.images;
	const testRoot = await mkdtemp(join(tmpdir(), "reelvault-image-cascade-"));
	serverConfig.paths.images = testRoot;
	const sourcePath = join(testRoot, "source.jpg");
	const raw = new Uint8Array(1600 * 1200 * 3);
	let offset = 0;
	for (let y = 0; y < 1200; y++) {
		for (let x = 0; x < 1600; x++) {
			const hash = ((x * 374761393 + y * 668265263) ^ ((x * 374761393 + y * 668265263) >> 13)) & 255;
			raw[offset++] = 90 + ((x >> 4) & 63) + (hash >> 2);
			raw[offset++] = 70 + ((y >> 4) & 63) + (hash >> 3);
			raw[offset++] = 110 + (((x + y) >> 4) & 63) + (hash >> 2);
		}
	}
	await write(
		sourcePath,
		await sharp(Buffer.from(raw), { raw: { width: 1600, height: 1200, channels: 3 } })
			.jpeg({ quality: 90 })
			.toBuffer(),
	);

	const sourceVersion = await pinSourceMtime(sourcePath, PINNED_MTIME_MS);

	return {
		previousImagesPath,
		testRoot,
		sourcePath,
		cacheDir: join(testRoot, ".cache"),
		sourceVersion,
	};
}

async function restoreCascadeFixture(fixture: CascadeFixture, imageIds: string[]): Promise<void> {
	for (const imageId of imageIds) invalidateImageVariants(imageId);
	serverConfig.paths.images = fixture.previousImagesPath;
	await rm(fixture.testRoot, { recursive: true, force: true });
}

async function sortedCacheNames(fixture: CascadeFixture): Promise<string[]> {
	return (await readdir(fixture.cacheDir)).toSorted();
}

describe("ImageOptimizationService cascade parent derivation", () => {
	it("derives a 640w variant from the cached 1000w variant at identical dimensions", async () => {
		const fixture = await seedCascadeFixture();

		try {
			const baseline = await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 600, quality: 85 }, "img-baseline");
			const baselineBytes = Buffer.from(await baseline.file.arrayBuffer());
			const baselineMetadata = await sharp(baselineBytes).metadata();

			await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 1000, quality: 85 }, "img-cascade");
			const derived = await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 600, quality: 85 }, "img-cascade");
			const derivedBytes = Buffer.from(await derived.file.arrayBuffer());
			const derivedMetadata = await sharp(derivedBytes).metadata();

			expect(baselineMetadata.width).toBe(640);
			expect(baselineMetadata.height).toBe(480);
			expect(derivedMetadata.width).toBe(640);
			expect(derivedMetadata.height).toBe(480);
			// Derivation is a second lossy pass: bytes differ, dimensions do not.
			expect(derivedBytes.equals(baselineBytes)).toBeFalse();
			expect(await sortedCacheNames(fixture)).toEqual([
				`img-baseline_640_0_85_${fixture.sourceVersion}.webp`,
				`img-cascade_1000_0_85_${fixture.sourceVersion}.webp`,
				`img-cascade_640_0_85_${fixture.sourceVersion}_from1000.webp`,
			]);
		} finally {
			await restoreCascadeFixture(fixture, ["img-baseline", "img-cascade"]);
		}
	});

	it("derives from the smallest cached variant that still covers the requested width", async () => {
		const fixture = await seedCascadeFixture();

		try {
			await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 828, quality: 85 }, "img-smallest");
			await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 1000, quality: 85 }, "img-smallest");
			const derived = await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 600, quality: 85 }, "img-smallest");
			const metadata = await sharp(Buffer.from(await derived.file.arrayBuffer())).metadata();

			expect(metadata.width).toBe(640);
			expect(metadata.height).toBe(480);
			expect(await sortedCacheNames(fixture)).toEqual([
				`img-smallest_1000_0_85_${fixture.sourceVersion}.webp`,
				`img-smallest_640_0_85_${fixture.sourceVersion}_from828.webp`,
				`img-smallest_828_0_85_${fixture.sourceVersion}.webp`,
			]);
		} finally {
			await restoreCascadeFixture(fixture, ["img-smallest"]);
		}
	});

	it("never derives from a smaller cached variant", async () => {
		const fixture = await seedCascadeFixture();

		try {
			await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 300, quality: 85 }, "img-no-upscale");
			const detail = await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 600, quality: 85 }, "img-no-upscale");
			const metadata = await sharp(Buffer.from(await detail.file.arrayBuffer())).metadata();

			expect(metadata.width).toBe(640);
			expect(metadata.height).toBe(480);
			expect(await sortedCacheNames(fixture)).toEqual([
				`img-no-upscale_256_0_85_${fixture.sourceVersion}.webp`,
				`img-no-upscale_640_0_85_${fixture.sourceVersion}.webp`,
			]);
		} finally {
			await restoreCascadeFixture(fixture, ["img-no-upscale"]);
		}
	});

	it("derives a 256w variant from the plain 1000w variant, not from a derived 640w variant", async () => {
		const fixture = await seedCascadeFixture();

		try {
			await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 1000, quality: 85 }, "img-one-gen");
			await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 600, quality: 85 }, "img-one-gen");
			const grid = await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 300, quality: 85 }, "img-one-gen");
			const metadata = await sharp(Buffer.from(await grid.file.arrayBuffer())).metadata();

			expect(metadata.width).toBe(256);
			expect(metadata.height).toBe(192);
			expect(await sortedCacheNames(fixture)).toEqual([
				`img-one-gen_1000_0_85_${fixture.sourceVersion}.webp`,
				`img-one-gen_256_0_85_${fixture.sourceVersion}_from1000.webp`,
				`img-one-gen_640_0_85_${fixture.sourceVersion}_from1000.webp`,
			]);
		} finally {
			await restoreCascadeFixture(fixture, ["img-one-gen"]);
		}
	});
});

describe("ImageOptimizationService cascade parent invalidation and eligibility", () => {
	it("re-encodes from the original once the parent variant file is deleted", async () => {
		const fixture = await seedCascadeFixture();

		try {
			const baseline = await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 600, quality: 85 }, "img-baseline");
			const baselineBytes = Buffer.from(await baseline.file.arrayBuffer());

			await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 1000, quality: 85 }, "img-evicted");
			await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 600, quality: 85 }, "img-evicted");

			await rm(join(fixture.cacheDir, `img-evicted_1000_0_85_${fixture.sourceVersion}.webp`));
			forgetImageVariant(`img-evicted_1000_0_85_${fixture.sourceVersion}.webp`);

			const rebuilt = await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 600, quality: 85 }, "img-evicted");
			const rebuiltBytes = Buffer.from(await rebuilt.file.arrayBuffer());
			const metadata = await sharp(rebuiltBytes).metadata();

			expect(metadata.width).toBe(640);
			expect(metadata.height).toBe(480);
			expect(rebuiltBytes).toEqual(baselineBytes);
			expect(await readFile(join(fixture.cacheDir, `img-evicted_640_0_85_${fixture.sourceVersion}.webp`))).toEqual(rebuiltBytes);
		} finally {
			await restoreCascadeFixture(fixture, ["img-baseline", "img-evicted"]);
		}
	});

	it("drops a derived variant descriptor with the per-image invalidation bucket", async () => {
		const fixture = await seedCascadeFixture();
		const derivedKey = `img-bucket_640_0_85_${fixture.sourceVersion}_from1000.webp`;

		try {
			await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 1000, quality: 85 }, "img-bucket");
			await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 600, quality: 85 }, "img-bucket");

			expect(getCachedImageVariant(derivedKey)?.byteLength).toBe((await readFile(join(fixture.cacheDir, derivedKey))).byteLength);

			invalidateImageVariants("img-bucket");

			expect(getCachedImageVariant(derivedKey)).toBeUndefined();
			expect(getCachedImageVariant(`img-bucket_1000_0_85_${fixture.sourceVersion}.webp`)).toBeUndefined();
		} finally {
			await restoreCascadeFixture(fixture, ["img-bucket"]);
		}
	});

	it("encodes from the original when the cached variant has a different height", async () => {
		const fixture = await seedCascadeFixture();

		try {
			await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 1000, quality: 85 }, "img-height");
			const boxed = await imageOptimizationService.getOptimizedImage(
				fixture.sourcePath,
				{ width: 600, height: 256, quality: 85 },
				"img-height",
			);
			const metadata = await sharp(Buffer.from(await boxed.file.arrayBuffer())).metadata();

			expect(metadata.width).toBe(341);
			expect(metadata.height).toBe(256);
			expect(await sortedCacheNames(fixture)).toEqual([
				`img-height_1000_0_85_${fixture.sourceVersion}.webp`,
				`img-height_640_256_85_${fixture.sourceVersion}.webp`,
			]);
		} finally {
			await restoreCascadeFixture(fixture, ["img-height"]);
		}
	});

	it("encodes from the original when the cached variant has a lower quality", async () => {
		const fixture = await seedCascadeFixture();

		try {
			await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 1000, quality: 60 }, "img-quality");
			const detail = await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 600, quality: 85 }, "img-quality");
			const metadata = await sharp(Buffer.from(await detail.file.arrayBuffer())).metadata();

			expect(metadata.width).toBe(640);
			expect(metadata.height).toBe(480);
			expect(await sortedCacheNames(fixture)).toEqual([
				`img-quality_1000_0_60_${fixture.sourceVersion}.webp`,
				`img-quality_640_0_85_${fixture.sourceVersion}.webp`,
			]);
		} finally {
			await restoreCascadeFixture(fixture, ["img-quality"]);
		}
	});
});

describe("ImageOptimizationService source freshness", () => {
	it("encodes a new variant when the source is rewritten in place", async () => {
		const previousImagesPath = serverConfig.paths.images;
		const testRoot = await mkdtemp(join(tmpdir(), "reelvault-image-fresh-"));
		serverConfig.paths.images = testRoot;
		const sourcePath = join(testRoot, "source.png");
		const cacheDir = join(testRoot, ".cache");

		try {
			await write(
				sourcePath,
				await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } } })
					.png()
					.toBuffer(),
			);
			const firstVersion = await pinSourceMtime(sourcePath, PINNED_MTIME_MS);
			const first = await imageOptimizationService.getOptimizedImage(sourcePath, { width: 32, quality: 60 }, "img-fresh");
			const firstBytes = Buffer.from(await first.file.arrayBuffer());
			const firstName = `img-fresh_32_0_60_${firstVersion}.webp`;

			expect(await readdir(cacheDir)).toEqual([firstName]);
			expect(await readFile(join(cacheDir, firstName))).toEqual(firstBytes);

			await write(
				sourcePath,
				await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 200, g: 100, b: 50, alpha: 1 } } })
					.png()
					.toBuffer(),
			);
			const secondVersion = await pinSourceMtime(sourcePath, PINNED_MTIME_MS + 1000);
			const second = await imageOptimizationService.getOptimizedImage(sourcePath, { width: 32, quality: 60 }, "img-fresh");
			const secondBytes = Buffer.from(await second.file.arrayBuffer());
			const secondName = `img-fresh_32_0_60_${secondVersion}.webp`;

			expect(secondBytes.equals(firstBytes)).toBeFalse();
			expect((await readdir(cacheDir)).toSorted()).toEqual([firstName, secondName].toSorted());
			expect(await readFile(join(cacheDir, secondName))).toEqual(secondBytes);

			// Same bytes rewritten again: the newer mtime alone changes the variant key.
			const thirdVersion = await pinSourceMtime(sourcePath, PINNED_MTIME_MS + 2000);
			await imageOptimizationService.getOptimizedImage(sourcePath, { width: 32, quality: 60 }, "img-fresh");
			const thirdName = `img-fresh_32_0_60_${thirdVersion}.webp`;

			expect((await readdir(cacheDir)).toSorted()).toEqual([firstName, secondName, thirdName].toSorted());
			expect(await readFile(join(cacheDir, thirdName))).toEqual(secondBytes);
		} finally {
			invalidateImageVariants("img-fresh");
			serverConfig.paths.images = previousImagesPath;
			await rm(testRoot, { recursive: true, force: true });
		}
	});

	it("refuses to serve a cached variant after the source file is deleted", async () => {
		const previousImagesPath = serverConfig.paths.images;
		const testRoot = await mkdtemp(join(tmpdir(), "reelvault-image-deleted-"));
		serverConfig.paths.images = testRoot;
		const sourcePath = join(testRoot, "source.png");
		const cacheDir = join(testRoot, ".cache");

		try {
			await write(
				sourcePath,
				await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } } })
					.png()
					.toBuffer(),
			);
			const sourceVersion = await pinSourceMtime(sourcePath, PINNED_MTIME_MS);
			await imageOptimizationService.getOptimizedImage(sourcePath, { width: 32, quality: 60 }, "img-deleted");

			await rm(sourcePath);

			await expect(imageOptimizationService.getOptimizedImage(sourcePath, { width: 32, quality: 60 }, "img-deleted")).rejects.toMatchObject(
				{
					name: "Error",
				},
			);
			expect(await readdir(cacheDir)).toEqual([`img-deleted_32_0_60_${sourceVersion}.webp`]);
		} finally {
			invalidateImageVariants("img-deleted");
			serverConfig.paths.images = previousImagesPath;
			await rm(testRoot, { recursive: true, force: true });
		}
	});

	it("refuses a variant request for a source file that never existed", async () => {
		const previousImagesPath = serverConfig.paths.images;
		const testRoot = await mkdtemp(join(tmpdir(), "reelvault-image-missing-"));
		serverConfig.paths.images = testRoot;

		try {
			const sourcePath = join(testRoot, "never.png");

			await expect(imageOptimizationService.getOptimizedImage(sourcePath, { width: 32, quality: 60 }, "img-missing")).rejects.toMatchObject(
				{
					name: "Error",
				},
			);
			expect(getCachedImageVariant("img-missing_32_0_60_0.webp")).toBeUndefined();
		} finally {
			invalidateImageVariants("img-missing");
			serverConfig.paths.images = previousImagesPath;
			await rm(testRoot, { recursive: true, force: true });
		}
	});
});

interface ParentProbeFixture {
	readonly previousImagesPath: string;
	readonly testRoot: string;
	readonly sourcePath: string;
	readonly cacheDir: string;
	readonly sourceVersion: string;
}

async function seedParentProbeFixture(): Promise<ParentProbeFixture> {
	const previousImagesPath = serverConfig.paths.images;
	const testRoot = await mkdtemp(join(tmpdir(), "reelvault-image-parent-probe-"));
	serverConfig.paths.images = testRoot;
	const sourcePath = join(testRoot, "source.png");
	const source = await sharp({
		create: { width: 64, height: 64, channels: 4, background: { r: 18, g: 52, b: 86, alpha: 1 } },
	})
		.png()
		.toBuffer();
	await write(sourcePath, source);
	const sourceVersion = await pinSourceMtime(sourcePath, PINNED_MTIME_MS);

	return { previousImagesPath, testRoot, sourcePath, cacheDir: join(testRoot, ".cache"), sourceVersion };
}

interface ParentProbeCase {
	readonly name: string;
	readonly requestWidth: number;
	readonly warmWidths: readonly number[];
	readonly outcome: "plain" | "derived" | "original";
	readonly parentWidth: number | null;
	/** Parent-candidate probes: boundedFileExists calls that are neither the requested plain key nor the derived key. */
	readonly parentProbes: number;
}

const PARENT_PROBE_CASES: readonly ParentProbeCase[] = [
	{
		name: "serves the requested variant itself without probing for a parent",
		requestWidth: 64,
		warmWidths: [64, 128],
		outcome: "plain",
		parentWidth: null,
		parentProbes: 0,
	},
	{
		name: "picks the 128w variant for a 64px request between cached 48w and 128w after two probes",
		requestWidth: 64,
		warmWidths: [48, 128],
		outcome: "derived",
		parentWidth: 128,
		parentProbes: 2,
	},
	{
		name: "picks the 64w variant for a 48px request below every cached width after one probe",
		requestWidth: 48,
		warmWidths: [64, 96],
		outcome: "derived",
		parentWidth: 64,
		parentProbes: 1,
	},
	{
		name: "encodes from the original for a 1920px request above every cached width with zero probes",
		requestWidth: 1920,
		warmWidths: [1500],
		outcome: "original",
		parentWidth: null,
		parentProbes: 0,
	},
	{
		name: "encodes from the original with no cached variant after probing every wider width",
		requestWidth: 384,
		warmWidths: [],
		outcome: "original",
		parentWidth: null,
		parentProbes: 8,
	},
	{
		name: "derives from the 640w variant for a 384px request after one probe",
		requestWidth: 384,
		warmWidths: [640],
		outcome: "derived",
		parentWidth: 640,
		parentProbes: 1,
	},
	{
		name: "derives from the smallest of the cached 640w and 1000w variants after two probes",
		requestWidth: 256,
		warmWidths: [640, 1000],
		outcome: "derived",
		parentWidth: 640,
		parentProbes: 2,
	},
];

describe("ImageOptimizationService parent variant search", () => {
	for (const testCase of PARENT_PROBE_CASES) {
		it(testCase.name, async () => {
			const fixture = await seedParentProbeFixture();
			const imageId = `img-parent-${testCase.requestWidth}-${testCase.warmWidths.join("-") || "none"}`;
			try {
				for (const width of testCase.warmWidths) {
					await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width, quality: 85 }, imageId);
				}

				const probes: string[] = [];
				const realBoundedFileExists = boundedFileExists;
				mockModuleWithRealExports("@/utils/filesystem/file.utils", {
					boundedFileExists: (path: string): Promise<boolean> => {
						probes.push(path);

						return realBoundedFileExists(path);
					},
				});
				const result = await imageOptimizationService.getOptimizedImage(
					fixture.sourcePath,
					{ width: testCase.requestWidth, quality: 85 },
					imageId,
				);
				restoreModuleMocks();

				const plainKey = `${imageId}_${testCase.requestWidth}_0_85_${fixture.sourceVersion}.webp`;
				const warmKeys = testCase.warmWidths.map((width) => `${imageId}_${width}_0_85_${fixture.sourceVersion}.webp`);
				const files = (await readdir(fixture.cacheDir)).toSorted();
				const parentProbes = probes.filter((path) => !(path.endsWith(plainKey) || path.includes("_from")));

				// The probe count is the invariant: the search stops at the first existing wider width.
				expect(parentProbes.length).toBe(testCase.parentProbes);

				let expectedKey: string;
				let expectedFiles: string[];
				switch (testCase.outcome) {
					case "derived": {
						expectedKey = `${imageId}_${testCase.requestWidth}_0_85_${fixture.sourceVersion}_from${testCase.parentWidth}.webp`;
						expectedFiles = [...warmKeys, expectedKey];
						break;
					}
					case "original": {
						expectedKey = plainKey;
						expectedFiles = [...warmKeys, plainKey];
						break;
					}
					case "plain": {
						expectedKey = plainKey;
						expectedFiles = warmKeys;
						break;
					}
				}

				// The selected width is the `_fromN` suffix of the derived key: a
				// different parent produces a different file list and key.
				expect(files).toEqual(expectedFiles.toSorted());
				expect(Buffer.from(await result.file.arrayBuffer())).toEqual(await readFile(join(fixture.cacheDir, expectedKey)));
			} finally {
				restoreModuleMocks();
				invalidateImageVariants(imageId);
				serverConfig.paths.images = fixture.previousImagesPath;
				await rm(fixture.testRoot, { recursive: true, force: true });
			}
		});
	}
});
