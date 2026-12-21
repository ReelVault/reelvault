import { describe, expect, it } from "bun:test";
import { readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import sharp from "sharp";

import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { removeTree } from "@/utils/filesystem/directory.utils";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { imageUploadService } from "./image-upload.service";

describe("ImageUploadService", () => {
	const MIB = 1_048_576;
	const target = { ownerType: "metadata" as const, ownerId: "metadata-1", variant: "poster" as const };

	it("refuses an upload above the live limit and reports the limit and the size", async () => {
		systemSettingsStore.setRuntimeValue("images.maxUploadBytes", MIB);
		try {
			const oversized = new File([new Uint8Array(2 * MIB)], "poster.png", { type: "image/png" });

			const failure = await imageUploadService.upload(oversized, target).catch((error: unknown) => error);

			expect(failure).toMatchObject({ code: "images.upload_too_large", params: { maxBytes: MIB, size: 2 * MIB } });
		} finally {
			systemSettingsStore.clearRuntimeValues();
		}
	});

	it("passes the size check once the live limit is raised above the file", async () => {
		systemSettingsStore.setRuntimeValue("images.maxUploadBytes", 64 * MIB);
		try {
			const large = new File([new Uint8Array(30 * MIB)], "poster.png", { type: "image/png" });

			const failure = await imageUploadService.upload(large, target).catch((error: unknown) => error);

			// Zero bytes are not a raster image: the content check refuses the file, not the size check.
			expect(failure).toMatchObject({ code: "images.unsupported_format" });
		} finally {
			systemSettingsStore.clearRuntimeValues();
		}
	});

	it("validates, optimizes and stores an uploaded image as WebP", async () => {
		const previousImagesPath = serverConfig.paths.images;
		const testRoot = join(tmpdir(), `reelvault-image-upload-${crypto.randomUUID()}`);
		serverConfig.paths.images = testRoot;

		try {
			const source = await sharp({
				create: {
					width: 640,
					height: 360,
					channels: 4,
					background: { r: 30, g: 60, b: 90, alpha: 1 },
				},
			})
				.png()
				.toBuffer();

			const result = await imageUploadService.upload(new File([source], "poster.png", { type: "image/png" }), {
				ownerType: "metadata",
				ownerId: "metadata-1",
				variant: "poster",
			});

			expect(result.contentType).toBe("image/webp");
			expect(result.width).toBe(240);
			expect(result.height).toBe(360);
			expect(result.fileSize).toBe((await stat(result.localPath)).size);
			expect(result.localPath.startsWith(join(testRoot, ".tmp"))).toBe(true);
			// The RIFF container carries the WebP brand at bytes 8 to 12.
			const bytes = new Uint8Array(await Bun.file(result.localPath).arrayBuffer());
			expect(new TextDecoder().decode(bytes.subarray(8, 12))).toBe("WEBP");
		} finally {
			serverConfig.paths.images = previousImagesPath;
			await removeTree(testRoot);
		}
	});

	it("rejects payloads whose magic bytes are not a supported raster image", async () => {
		const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>', "utf8");

		await expect(
			imageUploadService.upload(new File([svg], "poster.svg", { type: "image/svg+xml" }), {
				ownerType: "metadata",
				ownerId: "metadata-1",
				variant: "poster",
			}),
		).rejects.toMatchObject({ category: "validation", code: "images.unsupported_format" });

		await expect(
			imageUploadService.upload(new File([Buffer.from("definitely not an image")], "fake.png", { type: "image/png" }), {
				ownerType: "metadata",
				ownerId: "metadata-1",
				variant: "poster",
			}),
		).rejects.toMatchObject({ category: "validation", code: "images.unsupported_format" });
	});

	it("leaves no temporary file behind when the optimized image reports no dimensions", async () => {
		const previousImagesPath = serverConfig.paths.images;
		const testRoot = join(tmpdir(), `reelvault-image-upload-${crypto.randomUUID()}`);
		serverConfig.paths.images = testRoot;
		mockModuleWithRealExports("@/integrations/sharp/sharp.actions", {
			optimizeImageWithInfo: () => Promise.resolve({ data: Buffer.from("WEBP"), info: { format: "webp", width: 0, height: 0, size: 4 } }),
		});

		try {
			const source = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 1, g: 2, b: 3 } } })
				.png()
				.toBuffer();

			const failure = await imageUploadService
				.upload(new File([source], "poster.png", { type: "image/png" }), target)
				.catch((error: unknown) => error);

			expect(failure).toMatchObject({ category: "internal", code: "images.optimized_invalid" });
			expect(await readdir(join(testRoot, ".tmp")).catch(() => [])).toEqual([]);
		} finally {
			restoreModuleMocks();
			serverConfig.paths.images = previousImagesPath;
			await removeTree(testRoot);
		}
	});
});

describe("ImageUploadService damaged files", () => {
	const target = { ownerType: "metadata" as const, ownerId: "metadata-1", variant: "poster" as const };

	it("refuses a damaged image as the sender's file instead of failing the server", async () => {
		const whole = await sharp({ create: { width: 200, height: 300, channels: 3, background: { r: 200, g: 20, b: 20 } } })
			.png()
			.toBuffer();
		// The PNG signature survives, the pixel data does not.
		const damaged = whole.subarray(0, 40);

		const failure = await imageUploadService
			.upload(new File([damaged], "poster.png", { type: "image/png" }), target)
			.catch((error: unknown) => error);

		expect(failure).toMatchObject({ category: "validation", code: "images.unreadable" });
	});
});
