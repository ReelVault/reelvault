import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import sharp from "sharp";

import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { getImageMetadata, optimizeImageWithInfo } from "@/integrations/sharp/sharp.actions";
import { type ImageManifest, ImageManifestBatch, readImageManifest } from "@/services/images/image-manifest.utils";
import { createDirectory, removeTree } from "@/utils/filesystem/directory.utils";
import { deleteFile, fileExists, getFileStats, writeFileAtomic } from "@/utils/filesystem/file.utils";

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
const BATCHED_POSTER_MANIFEST: ImageManifest = {
	version: 1,
	ownerStableKey: "owner-key",
	entries: [
		{
			imageType: "poster",
			stableKey: STABLE_KEY,
			sourceHash: SOURCE_HASH,
			localPath: STABLE_PATH,
			contentType: "image/webp",
			width: 320,
			height: 240,
			fileSize: 4,
		},
	],
};
const URL = "https://example.test/poster.jpg";
const TARGET = { ownerStableKey: "owner-key" };

interface PipelineConfig {
	metadataFormat?: string | undefined;
	downloadSucceeds?: boolean | undefined;
	downloadError?: Error | undefined;
	writeSucceeds?: boolean | undefined;
	sourceSize?: number | undefined;
	sourceIsFile?: boolean | undefined;
	libraryFileConfined?: boolean | undefined;
	/** Holds every directory creation open until the test releases it. */
	directoryGate?: Promise<unknown> | undefined;
}

interface PipelineSpies {
	downloads: Array<{ url: string; destination: string; maxBytes?: number | undefined }>;
	deleted: string[];
	renamed: Array<[string, string]>;
	createdDirectories: string[];
	checkedPaths: string[];
	existingPaths: Set<string>;
	metadataPaths: string[];
	optimizedInputs: string[];
	manifests: Array<{ owner: string; imageType: string; stableKey: string }>;
}

function createPipeline(config: PipelineConfig = {}): { pipeline: ImageDownloadPipeline; spies: PipelineSpies } {
	const spies: PipelineSpies = {
		downloads: [],
		deleted: [],
		renamed: [],
		createdDirectories: [],
		checkedPaths: [],
		existingPaths: new Set(),
		metadataPaths: [],
		optimizedInputs: [],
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
		getImageMetadata: (filePath: string) => {
			spies.metadataPaths.push(filePath);

			return Promise.resolve({ format: config.metadataFormat ?? "png" });
		},
		getFileStats: async () => ({ size: config.sourceSize ?? 1024, isFile: () => config.sourceIsFile ?? true }),
		optimizeImageWithInfo: (input: string) => {
			spies.optimizedInputs.push(input);

			return Promise.resolve({ data: DATA, info: { format: "webp", width: 320, height: 240, size: DATA.byteLength } });
		},
		writeFileAtomic: () => {
			if (config.writeSucceeds === false) return Promise.reject(new Error("disk full"));

			return Promise.resolve();
		},
		deleteFile: (path) => {
			spies.deleted.push(path);

			return Promise.resolve(true);
		},
		fileExists: (path) => {
			spies.checkedPaths.push(path);

			return Promise.resolve(spies.existingPaths.has(path));
		},
		renameFile: (from, to) => {
			spies.renamed.push([from, to]);

			return Promise.resolve();
		},
		createDirectory: (path) => {
			spies.createdDirectories.push(path);

			return config.directoryGate ?? Promise.resolve(true);
		},
		resolveVariant: (variant) => ({ width: variant === "poster" ? 1000 : 1920, height: null, quality: 75 }),
		imageTmpPath: () => "/images/.tmp",
		imagesRoot: () => "/images",
		recordManifest: (owner, imageType, image) => {
			spies.manifests.push({ owner, imageType, stableKey: image.stableKey });

			return Promise.resolve();
		},
		resolveLibraryFilePath: (path) => Promise.resolve(config.libraryFileConfined === false ? undefined : path),
	});

	return { pipeline, spies };
}

function createRealPipeline(root: string): ImageDownloadPipeline {
	return new ImageDownloadPipeline({
		download: () => Promise.reject(new Error("local artwork is never downloaded")),
		getImageMetadata: (filePath, priority) => getImageMetadata(filePath, priority),
		getFileStats: (filePath) => getFileStats(filePath),
		optimizeImageWithInfo: (input, options, signal, priority) => optimizeImageWithInfo(input, options, signal, priority),
		writeFileAtomic: (path, content) => writeFileAtomic(path, content),
		deleteFile: (path) => deleteFile(path),
		fileExists: (path) => fileExists(path),
		renameFile: (from, to) => rename(from, to),
		createDirectory: (path) => createDirectory(path),
		resolveVariant: () => ({ width: 128, height: null, quality: 60, effort: 4 }),
		imageTmpPath: () => join(root, ".tmp"),
		imagesRoot: () => root,
		recordManifest: () => Promise.resolve(),
		resolveLibraryFilePath: (path) => Promise.resolve(path),
	});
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

	test("checks the stable path without waiting for the directory creation", async () => {
		let releaseDirectory: (() => void) | undefined;
		const directoryGate = new Promise<void>((resolve) => {
			releaseDirectory = resolve;
		});
		const { pipeline, spies } = createPipeline({ directoryGate });
		spies.existingPaths.add(STABLE_PATH);

		const pending = pipeline.placeAtStablePath("/images/.tmp/source.webp", {
			ownerStableKey: "owner-key",
			imageType: "poster",
			sourceHash: SOURCE_HASH,
		});

		// Both independent operations start at once: the existence check runs
		// although the mkdir has not resolved yet (serialised, it never starts).
		expect(spies.checkedPaths).toEqual([STABLE_PATH]);
		releaseDirectory?.();
		await expect(pending).resolves.toMatchObject({ created: false });
		expect(spies.createdDirectories).toEqual(["/images/posters"]);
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
});

/** Runs one pipeline entry point against an open batch and returns the manifest its flush wrote. */
async function runBatchedPoster(
	prefix: string,
	run: (pipeline: ImageDownloadPipeline, batch: ImageManifestBatch) => Promise<void>,
): Promise<ImageManifest | undefined> {
	const root = await mkdtemp(join(tmpdir(), prefix));
	try {
		const { pipeline, spies } = createPipeline();
		const batch = new ImageManifestBatch(root);

		await run(pipeline, batch);

		expect(spies.manifests).toEqual([]);
		expect(await readImageManifest(root, "owner-key")).toBeUndefined();

		await batch.flush();

		return await readImageManifest(root, "owner-key");
	} finally {
		await removeTree(root);
	}
}

describe("ImageDownloadPipeline batched manifest", () => {
	test("downloadAndPrepare collects the entry into the batch instead of recording it now", async () => {
		const stored = await runBatchedPoster("reelvault-pipeline-batch-", async (pipeline, batch) => {
			await pipeline.downloadAndPrepare(URL, TARGET, "poster", "poster", { manifestBatch: batch });
		});

		expect(stored).toEqual(BATCHED_POSTER_MANIFEST);
	});

	test("prepareLocalArtwork collects the entry into the batch instead of recording it now", async () => {
		const stored = await runBatchedPoster("reelvault-pipeline-batch-local-", async (pipeline, batch) => {
			await pipeline.prepareLocalArtwork("/media/Movie/folder.jpg", TARGET, "poster", "poster", { manifestBatch: batch });
		});

		expect(stored).toEqual(BATCHED_POSTER_MANIFEST);
	});

	test("a failed download collects no entry into the batch", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-pipeline-batch-fail-"));
		try {
			const { pipeline, spies } = createPipeline({ downloadSucceeds: false });
			const batch = new ImageManifestBatch(root);

			await expect(pipeline.downloadAndPrepare(URL, TARGET, "poster", "poster", { manifestBatch: batch })).rejects.toMatchObject({
				category: "validation",
				code: "images.download_failed",
			});
			expect(spies.manifests).toEqual([]);

			await batch.flush();

			expect(await readImageManifest(root, "owner-key")).toBeUndefined();
		} finally {
			await removeTree(root);
		}
	});
});

describe("ImageDownloadPipeline local artwork", () => {
	test("prepareLocalArtwork reads the local file in place without a temporary copy", async () => {
		const { pipeline, spies } = createPipeline();

		const result = await pipeline.prepareLocalArtwork("/media/Movie/folder.jpg", TARGET, "poster", "poster");

		expect(spies.downloads).toEqual([]);
		expect(spies.metadataPaths).toEqual(["/media/Movie/folder.jpg"]);
		expect(spies.optimizedInputs).toEqual(["/media/Movie/folder.jpg"]);
		expect(spies.deleted).toEqual([]);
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

	test("prepareLocalArtwork refuses a source outside the library roots before reading it", async () => {
		const { pipeline, spies } = createPipeline({ libraryFileConfined: false });

		await expect(pipeline.prepareLocalArtwork("/etc/passwd", TARGET, "poster", "poster")).rejects.toMatchObject({
			category: "not_found",
			code: "images.local_source_missing",
		});
		expect(spies.optimizedInputs).toEqual([]);
		expect(spies.metadataPaths).toEqual([]);
	});

	test("prepareLocalArtwork refuses an oversized local file before opening it", async () => {
		const { pipeline, spies } = createPipeline({ sourceSize: 512 * 1024 * 1024 });

		await expect(pipeline.prepareLocalArtwork("/media/Movie/folder.jpg", TARGET, "poster", "poster")).rejects.toMatchObject({
			category: "validation",
			code: "images.local_source_too_large",
		});
		expect(spies.metadataPaths).toEqual([]);
		expect(spies.optimizedInputs).toEqual([]);
		expect(spies.deleted).toEqual([]);
	});

	test("prepareLocalArtwork refuses a local source that is not a regular file before opening it", async () => {
		const { pipeline, spies } = createPipeline({ sourceIsFile: false });

		await expect(pipeline.prepareLocalArtwork("/media/Movie/folder.jpg", TARGET, "poster", "poster")).rejects.toMatchObject({
			category: "validation",
			code: "images.local_source_missing",
		});
		expect(spies.metadataPaths).toEqual([]);
		expect(spies.optimizedInputs).toEqual([]);
		expect(spies.deleted).toEqual([]);
	});

	test("prepareLocalArtwork rejects a local file without a recognized format", async () => {
		const { pipeline, spies } = createPipeline({ metadataFormat: "" });

		await expect(pipeline.prepareLocalArtwork("/media/Movie/folder.jpg", TARGET, "poster", "poster")).rejects.toMatchObject({
			category: "validation",
			code: "images.format_unrecognized",
		});
		expect(spies.metadataPaths).toEqual(["/media/Movie/folder.jpg"]);
		expect(spies.optimizedInputs).toEqual([]);
		expect(spies.deleted).toEqual([]);
	});

	test("prepareLocalArtwork leaves the local file in place when the optimized write fails", async () => {
		const { pipeline, spies } = createPipeline({ writeSucceeds: false });

		await expect(pipeline.prepareLocalArtwork("/media/Movie/folder.jpg", TARGET, "poster", "poster")).rejects.toMatchObject({
			category: "internal",
			code: "image.write_failed",
		});
		expect(spies.optimizedInputs).toEqual(["/media/Movie/folder.jpg"]);
		expect(spies.deleted).toEqual([]);
	});
});

describe("ImageDownloadPipeline local files on disk", () => {
	test("prepareLocalArtwork stores webp from a real local file and leaves its bytes unchanged", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-local-artwork-"));
		try {
			const sourcePath = join(root, "library", "folder.jpg");
			const sourceBytes = await sharp({
				create: { width: 640, height: 360, channels: 4, background: { r: 24, g: 48, b: 72, alpha: 1 } },
			})
				.jpeg({ quality: 85 })
				.toBuffer();
			await createDirectory(join(root, "library"));
			await writeFile(sourcePath, sourceBytes);

			const result = await createRealPipeline(root).prepareLocalArtwork(sourcePath, TARGET, "poster", "poster");

			expect(result.contentType).toBe("image/webp");
			expect(result.width).toBe(128);
			expect(result.height).toBe(72);
			const outputBytes = await readFile(result.localPath);
			expect(createHash("sha256").update(outputBytes).digest("hex")).toBe(result.sourceHash);
			expect(await readFile(sourcePath)).toEqual(sourceBytes);
			expect((await readdir(join(root, ".tmp"))).filter((name) => name.endsWith(".source.tmp"))).toEqual([]);
			expect((await readdir(join(root, "posters"))).filter((name) => name.endsWith(".source.tmp"))).toEqual([]);
		} finally {
			await removeTree(root);
		}
	});

	test("prepareLocalArtwork leaves an oversized real local file untouched", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-local-artwork-oversized-"));
		systemSettingsStore.setRuntimeValue("images.maxUploadBytes", 1_048_576);
		try {
			const sourcePath = join(root, "library", "folder.jpg");
			await createDirectory(join(root, "library"));
			await writeFile(sourcePath, Buffer.alloc(2_097_152, 7));

			await expect(createRealPipeline(root).prepareLocalArtwork(sourcePath, TARGET, "poster", "poster")).rejects.toMatchObject({
				category: "validation",
				code: "images.local_source_too_large",
				params: { maxBytes: 1_048_576 },
			});
			expect((await stat(sourcePath)).size).toBe(2_097_152);
			expect(await readFile(sourcePath)).toEqual(Buffer.alloc(2_097_152, 7));
			expect((await readdir(join(root, ".tmp"))).filter((name) => name.endsWith(".source.tmp"))).toEqual([]);
		} finally {
			systemSettingsStore.clearRuntimeValues();
			await removeTree(root);
		}
	});
});
