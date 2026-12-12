import { describe, expect, it, spyOn } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { write } from "bun";
import sharp from "sharp";
import { serverConfig } from "@/config/server/server.config";
import { PromiseTimeoutError } from "@/utils/async/promise.utils";
import { getStorageHealthPort, registerStorageHealthPort } from "@/utils/storage/storage-health.ports";
import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { sourceVersionCache } from "./cache/source-version.cache";
import { imageOptimizationService } from "./image-optimization.service";
import { forgetImageVariant, getCachedImageVariant, invalidateImageVariants } from "./image-variant.cache";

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
		const versionStub = stubMethod(sourceVersionCache, "read", () => Promise.resolve("123:456"));
		const sourcePath = join(testRoot, "source.png");
		const source = await sharp({
			create: { width: 64, height: 64, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } },
		})
			.png()
			.toBuffer();
		await write(sourcePath, source);

		try {
			await imageOptimizationService.getOptimizedImage(sourcePath, { width: 1000, height: 256, quality: 85 }, "img-42");

			expect(await readdir(join(testRoot, ".cache"))).toEqual(["img-42_1000_256_85_123-456.webp"]);
		} finally {
			versionStub.restore();
			serverConfig.paths.images = previousImagesPath;
			await rm(testRoot, { recursive: true, force: true });
		}
	});
});

interface VariantProbeFixture {
	readonly previousImagesPath: string;
	readonly testRoot: string;
	readonly sourcePath: string;
	readonly cachePath: string;
	readonly versionStub: ReturnType<typeof stubMethod>;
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

	return {
		previousImagesPath,
		testRoot,
		sourcePath,
		cachePath: join(testRoot, ".cache", `${imageId}_32_0_60_v1.webp`),
		versionStub: stubMethod(sourceVersionCache, "read", () => Promise.resolve("v1")),
	};
}

async function restoreVariantProbeFixture(fixture: VariantProbeFixture, imageId: string): Promise<void> {
	invalidateImageVariants(imageId);
	fixture.versionStub.restore();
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
	readonly versionStub: ReturnType<typeof stubMethod>;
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

	return {
		previousImagesPath,
		testRoot,
		sourcePath,
		cacheDir: join(testRoot, ".cache"),
		versionStub: stubMethod(sourceVersionCache, "read", () => Promise.resolve("v1")),
	};
}

async function restoreCascadeFixture(fixture: CascadeFixture, imageIds: string[]): Promise<void> {
	for (const imageId of imageIds) invalidateImageVariants(imageId);
	fixture.versionStub.restore();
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
				"img-baseline_640_0_85_v1.webp",
				"img-cascade_1000_0_85_v1.webp",
				"img-cascade_640_0_85_v1_from1000.webp",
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
				"img-smallest_1000_0_85_v1.webp",
				"img-smallest_640_0_85_v1_from828.webp",
				"img-smallest_828_0_85_v1.webp",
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
			expect(await sortedCacheNames(fixture)).toEqual(["img-no-upscale_256_0_85_v1.webp", "img-no-upscale_640_0_85_v1.webp"]);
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
				"img-one-gen_1000_0_85_v1.webp",
				"img-one-gen_256_0_85_v1_from1000.webp",
				"img-one-gen_640_0_85_v1_from1000.webp",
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

			await rm(join(fixture.cacheDir, "img-evicted_1000_0_85_v1.webp"));
			forgetImageVariant("img-evicted_1000_0_85_v1.webp");

			const rebuilt = await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 600, quality: 85 }, "img-evicted");
			const rebuiltBytes = Buffer.from(await rebuilt.file.arrayBuffer());
			const metadata = await sharp(rebuiltBytes).metadata();

			expect(metadata.width).toBe(640);
			expect(metadata.height).toBe(480);
			expect(rebuiltBytes).toEqual(baselineBytes);
			expect(await readFile(join(fixture.cacheDir, "img-evicted_640_0_85_v1.webp"))).toEqual(rebuiltBytes);
		} finally {
			await restoreCascadeFixture(fixture, ["img-baseline", "img-evicted"]);
		}
	});

	it("drops a derived variant descriptor with the per-image invalidation bucket", async () => {
		const fixture = await seedCascadeFixture();
		const derivedKey = "img-bucket_640_0_85_v1_from1000.webp";

		try {
			await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 1000, quality: 85 }, "img-bucket");
			await imageOptimizationService.getOptimizedImage(fixture.sourcePath, { width: 600, quality: 85 }, "img-bucket");

			expect(getCachedImageVariant(derivedKey)?.byteLength).toBe((await readFile(join(fixture.cacheDir, derivedKey))).byteLength);

			invalidateImageVariants("img-bucket");

			expect(getCachedImageVariant(derivedKey)).toBeUndefined();
			expect(getCachedImageVariant("img-bucket_1000_0_85_v1.webp")).toBeUndefined();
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
			expect(await sortedCacheNames(fixture)).toEqual(["img-height_1000_0_85_v1.webp", "img-height_640_256_85_v1.webp"]);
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
			expect(await sortedCacheNames(fixture)).toEqual(["img-quality_1000_0_60_v1.webp", "img-quality_640_0_85_v1.webp"]);
		} finally {
			await restoreCascadeFixture(fixture, ["img-quality"]);
		}
	});
});
