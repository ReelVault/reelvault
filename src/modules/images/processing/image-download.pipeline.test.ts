import { describe, expect, test } from "bun:test";
import { serverConfig } from "@/config/server/server.config";
import { ImageDownloadPipeline } from "./image-download.pipeline";

const DATA = Buffer.from([1, 2, 3, 4]);
const TEMP_WEBP_PATH = /^\/images\/\.tmp\/.+\.webp$/;
// Derived by hand from the storage algorithm, so a change in the key or path
// format breaks this test instead of being mirrored by it:
// sha256([1,2,3,4]) → source hash; the key is "v1:local:" + hex("image") +
// hex("owner-key:poster:<source hash>"); the path is "/images/posters/" +
// sha256(<key>) + ".webp".
const SOURCE_HASH = "9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a";
const STABLE_KEY =
	"v1:local:696d616765:6f776e65722d6b65793a706f737465723a39663634613734376531623937663133316661626236623434373239366339623666303230316537396662336335333536653663373765383962366138303661";
const STABLE_PATH = "/images/posters/9c414d6046be20fa889ea6071f6d0b7bf20c6519e63fa3dc3bab31e703701116.webp";
const URL = "https://example.test/poster.jpg";
const TARGET = { ownerStableKey: "owner-key" };

interface PipelineConfig {
	metadataFormat?: string | undefined;
	downloadSucceeds?: boolean | undefined;
	downloadError?: Error | undefined;
	writeSucceeds?: boolean | undefined;
	sourceSize?: number | undefined;
}

interface PipelineSpies {
	downloads: Array<{ url: string; destination: string; maxBytes?: number | undefined }>;
	deleted: string[];
	renamed: Array<[string, string]>;
	createdDirectories: string[];
	existingPaths: Set<string>;
	localCopies: Array<{ from: string; to: string }>;
	manifests: Array<{ owner: string; imageType: string; stableKey: string }>;
}

function createPipeline(config: PipelineConfig = {}): { pipeline: ImageDownloadPipeline; spies: PipelineSpies } {
	const spies: PipelineSpies = {
		downloads: [],
		deleted: [],
		renamed: [],
		createdDirectories: [],
		existingPaths: new Set(),
		localCopies: [],
		manifests: [],
	};
	const pipeline = new ImageDownloadPipeline({
		download: async (url, destination, downloadOptions) => {
			spies.downloads.push({ url, destination, maxBytes: downloadOptions?.maxBytes });
			try {
				if (config.downloadSucceeds === false) throw config.downloadError ?? new Error("boom");

				await downloadOptions?.validate?.(destination);

				return true;
			} catch (error) {
				downloadOptions?.onError?.(error);

				return false;
			}
		},
		copyLocalFile: (from: string, to: string) => {
			spies.localCopies.push({ from, to });

			return Promise.resolve();
		},
		getImageMetadata: async () => ({ format: config.metadataFormat ?? "png" }),
		getFileStats: async () => ({ size: config.sourceSize ?? 1024 }),
		optimizeImageWithInfo: async () => ({ data: DATA, info: { format: "webp", width: 320, height: 240, size: DATA.byteLength } }),
		writeFileAtomic: () => {
			if (config.writeSucceeds === false) return Promise.reject(new Error("disk full"));

			return Promise.resolve();
		},
		deleteFile: (path) => {
			spies.deleted.push(path);

			return Promise.resolve(true);
		},
		fileExists: async (path) => spies.existingPaths.has(path),
		renameFile: (from, to) => {
			spies.renamed.push([from, to]);

			return Promise.resolve();
		},
		createDirectory: (path) => {
			spies.createdDirectories.push(path);

			return Promise.resolve(true);
		},
		resolveVariant: (variant) => ({ width: variant === "poster" ? 1000 : 1920, height: null, quality: 75 }),
		imageTmpPath: () => "/images/.tmp",
		imagesRoot: () => "/images",
		recordManifest: (owner, imageType, image) => {
			spies.manifests.push({ owner, imageType, stableKey: image.stableKey });

			return Promise.resolve();
		},
	});

	return { pipeline, spies };
}

describe("ImageDownloadPipeline", () => {
	test("downloads, optimizes and moves the image to its stable path", async () => {
		const { pipeline, spies } = createPipeline();

		const result = await pipeline.downloadAndPrepare(URL, TARGET, "poster", "poster");

		expect(spies.downloads).toEqual([{ url: URL, destination: expect.any(String), maxBytes: serverConfig.images.maxUploadBytes }]);
		expect(result).toEqual({
			contentType: "image/webp",
			width: 320,
			height: 240,
			fileSize: DATA.byteLength,
			sourceHash: SOURCE_HASH,
			localPath: STABLE_PATH,
			stableKey: STABLE_KEY,
		});
		expect(spies.createdDirectories).toEqual(["/images/.tmp", "/images/posters"]);
		expect(spies.renamed).toEqual([[expect.stringMatching(TEMP_WEBP_PATH), STABLE_PATH]]);
		expect(spies.manifests).toEqual([{ owner: "owner-key", imageType: "poster", stableKey: STABLE_KEY }]);
	});

	test("discards the temporary file when the stable path already exists", async () => {
		const { pipeline, spies } = createPipeline();
		spies.existingPaths.add(STABLE_PATH);

		const result = await pipeline.downloadAndPrepare(URL, TARGET, "poster", "poster");

		expect(result.localPath).toBe(STABLE_PATH);
		expect(spies.renamed).toEqual([]);
		expect(spies.deleted.filter((path) => path.endsWith(".webp"))).toEqual([expect.stringMatching(TEMP_WEBP_PATH)]);
	});

	test("rejects a failed download with its coded validation error and removes the temporary files", async () => {
		const { pipeline, spies } = createPipeline({ downloadSucceeds: false, downloadError: new Error("storage dead") });

		await expect(pipeline.downloadAndPrepare(URL, TARGET, "poster", "poster")).rejects.toMatchObject({
			category: "validation",
			code: "images.download_failed",
		});
		expect(spies.deleted.filter((path) => path.endsWith(".source.tmp"))).toHaveLength(1);
	});

	test("rejects a download whose bytes carry no recognized image format", async () => {
		const { pipeline } = createPipeline({ metadataFormat: "" });

		await expect(pipeline.downloadAndPrepare(URL, TARGET, "poster", "poster")).rejects.toMatchObject({
			category: "validation",
			code: "images.download_failed",
		});
	});

	test("rejects formats outside the content-type allowlist", async () => {
		const { pipeline } = createPipeline({ metadataFormat: "dng" });

		await expect(pipeline.downloadAndPrepare(URL, TARGET, "poster", "poster")).rejects.toMatchObject({
			category: "validation",
			code: "images.download_failed",
		});
	});

	test("throws an InternalError and cleans up temporaries when the optimized write fails", async () => {
		const { pipeline, spies } = createPipeline({ writeSucceeds: false });

		await expect(pipeline.downloadAndPrepare(URL, TARGET, "poster", "poster")).rejects.toMatchObject({
			category: "internal",
			code: "image.write_failed",
		});
		expect(spies.deleted.filter((path) => path.endsWith(".source.tmp"))).toHaveLength(1);
	});

	test("prepareLocalArtwork optimizes a local file through the same persist path", async () => {
		const { pipeline, spies } = createPipeline();

		const result = await pipeline.prepareLocalArtwork("/media/Movie/folder.jpg", TARGET, "poster", "poster");

		expect(spies.downloads).toEqual([]);
		expect(spies.localCopies).toEqual([{ from: "/media/Movie/folder.jpg", to: expect.any(String) }]);
		expect(result).toEqual({
			contentType: "image/webp",
			width: 320,
			height: 240,
			fileSize: DATA.byteLength,
			sourceHash: SOURCE_HASH,
			localPath: STABLE_PATH,
			stableKey: STABLE_KEY,
		});
	});

	test("prepareLocalArtwork refuses an oversized local file before copying it", async () => {
		const { pipeline, spies } = createPipeline({ sourceSize: 512 * 1024 * 1024 });

		await expect(pipeline.prepareLocalArtwork("/media/Movie/folder.jpg", TARGET, "poster", "poster")).rejects.toMatchObject({
			category: "validation",
			code: "images.local_source_too_large",
		});
		expect(spies.localCopies).toEqual([]);
	});

	test("prepareLocalArtwork rejects a local file without a recognized format", async () => {
		const { pipeline } = createPipeline({ metadataFormat: "" });

		await expect(pipeline.prepareLocalArtwork("/media/Movie/folder.jpg", TARGET, "poster", "poster")).rejects.toMatchObject({
			category: "validation",
			code: "images.format_unrecognized",
		});
	});
});
