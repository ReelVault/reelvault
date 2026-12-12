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
import { invalidateImageVariants } from "./image-variant.cache";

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
