import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";

import { serverConfig } from "@/config/server/server.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { ImageOwnerTarget, PersistedImageInput } from "@/repositories/images/images.repository";
import { readImageManifest, recordImageManifest, removeImageManifestEntry } from "@/services/images/image-manifest.utils";
import { createSemaphore } from "@/utils/async/promise.utils";
import type { CatalogImageType } from "@/utils/images/image-storage.utils";

import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { ImageProcessingService, imageProcessingService } from "./image-processing.service";
import type { UploadedImage } from "./image-upload.service";

interface UploadSpies {
	placedUploads: Array<{ ownerStableKey: string; imageType: string; sourceHash: string }>;
	manifests: Array<{ owner: string; imageType: string; stableKey: string }>;
	removedManifests: string[];
	deleted: string[];
}

async function deleteTestFile(spies: UploadSpies, path: string): Promise<boolean> {
	spies.deleted.push(path);
	try {
		await unlink(path);

		return true;
	} catch {
		return false;
	}
}

async function placeTestUpload(
	config: ServiceConfig,
	spies: UploadSpies,
	localPath: string,
	source: { ownerStableKey: string; imageType: string; sourceHash: string },
): Promise<{ localPath: string; stableKey: string; created: boolean }> {
	spies.placedUploads.push({ ...source });
	const stableKey = `${source.ownerStableKey}:${source.imageType}`;
	if (!config.stableRoot) return { localPath, stableKey, created: false };
	const stablePath = join(config.stableRoot, `${source.imageType}.webp`);
	await mkdir(config.stableRoot, { recursive: true });
	if (await Bun.file(stablePath).exists()) {
		await rm(localPath, { force: true });

		return { localPath: stablePath, stableKey, created: false };
	}
	await rename(localPath, stablePath);

	return { localPath: stablePath, stableKey, created: true };
}

async function recordTestManifest(
	config: ServiceConfig,
	spies: UploadSpies,
	owner: string,
	imageType: string,
	image: PersistedImageInput,
): Promise<void> {
	if (config.recordManifestError) throw new Error("manifest unavailable");
	spies.manifests.push({ owner, imageType, stableKey: image.stableKey });
	if (config.manifestRoot) await recordImageManifest(owner, imageType, image, config.manifestRoot);
}

async function removeTestManifest(
	config: ServiceConfig,
	spies: UploadSpies,
	owner: string,
	imageType: string,
	stableKey: string,
): Promise<boolean> {
	spies.removedManifests.push(`${owner}:${imageType}:${stableKey}`);
	if (!config.manifestRoot) return false;

	return await removeImageManifestEntry(owner, imageType, stableKey, config.manifestRoot);
}

const PERSISTED: PersistedImageInput = {
	localPath: "/images/posters/persisted.webp",
	contentType: "image/webp",
	width: 320,
	height: 240,
	fileSize: 4,
	sourceHash: "source-hash",
	stableKey: "v1:local:stable",
};

const UPLOADED: UploadedImage = {
	localPath: "/images/.tmp/upload.webp",
	contentType: "image/webp",
	width: 100,
	height: 200,
	fileSize: 9,
	sourceHash: "upload-hash",
};

const manifestEntryFor = (imageType: string) => ({
	imageType,
	stableKey: "v1:local:stable",
	sourceHash: "source-hash",
	localPath: "/images/posters/persisted.webp",
	contentType: "image/webp",
	width: 320,
	height: 240,
	fileSize: 4,
});

const ADOPTED: PersistedImageInput = {
	localPath: "/images/posters/adopted.webp",
	contentType: "image/webp",
	width: 640,
	height: 360,
	fileSize: 12,
	sourceHash: "adopted-hash",
	stableKey: "v1:local:adopted",
};

interface ServiceConfig {
	currentLocalPath?: string | undefined;
	fileExists?: boolean | undefined;
	downloadErrorFor?: ((url: string) => Error | undefined) | undefined;
	replaceErrorFor?: ((type: string) => Error | undefined) | undefined;
	adoptable?: PersistedImageInput | undefined;
	mediaPath?: string | undefined;
	ioConcurrency?: number | undefined;
	/** When set, upload placement moves the real temp file here and manifest entries use this root. */
	stableRoot?: string | undefined;
	manifestRoot?: string | undefined;
	/** When set, the download stub sleeps this long before its encode stage. */
	downloadDelayMs?: number | undefined;
	encodeDelayMs?: number | undefined;
	/** Encode-stage semaphore cap, mirroring sharpSemaphore in sharp.actions. */
	encodeCap?: number | undefined;
	/** Runs before the replace outcome is decided, so a test can interleave a racing writer. */
	onReplace?: ((image: PersistedImageInput) => Promise<void> | void) | undefined;
	/** Makes the manifest record write fail after the upload was placed. */
	recordManifestError?: boolean | undefined;
}

const sleep = (ms: number) =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});

/** The downloadAndPrepare stub: records the call, optionally sleeps as a slow
 * download, then runs the encode stage. */
function createDownloadStub(
	config: ServiceConfig,
	spies: UploadSpies & {
		downloads: Array<{
			url: string;
			variant: string;
			imageType: string;
			target: { ownerStableKey: string; currentLocalPath?: string | undefined };
		}>;
	},
	runEncode: (encodeDelayMs: number) => Promise<PersistedImageInput>,
) {
	return async (
		url: string,
		target: ImageOwnerTarget,
		variant: CatalogImageType | "avatar",
		imageType: string,
		options?: {
			manifestBatch?: { record: (ownerStableKey: string, type: string, image: PersistedImageInput) => void } | undefined;
		},
	) => {
		spies.downloads.push({
			url,
			variant,
			imageType,
			target: { ownerStableKey: target.ownerStableKey, currentLocalPath: target.currentLocalPath },
		});
		const error = config.downloadErrorFor?.(url);
		if (error) throw error;

		let persisted = PERSISTED;
		if (config.downloadDelayMs !== undefined) {
			// awaits: sequential — the encode starts only once this download landed.
			await sleep(config.downloadDelayMs);

			persisted = await runEncode(config.encodeDelayMs ?? 0);
		}
		// Like the real pipeline: a placed image is collected into the batch when one is
		// open, otherwise it is recorded immediately.
		if (options?.manifestBatch) {
			options.manifestBatch.record(target.ownerStableKey, imageType, persisted);
		} else {
			await recordTestManifest(config, spies, target.ownerStableKey, imageType, persisted);
		}

		return persisted;
	};
}

/** The encode stage of the timed download stub: sleeps inside a semaphore
 * capped like sharpSemaphore and records the peak concurrent encodes. */
function createEncodeStage(encodeCap: number, spies: { maxConcurrentEncodes: number }) {
	const semaphore = createSemaphore(encodeCap);
	let active = 0;

	return async (encodeDelayMs: number) =>
		await semaphore.run(async () => {
			active++;
			spies.maxConcurrentEncodes = Math.max(spies.maxConcurrentEncodes, active);
			try {
				await sleep(encodeDelayMs);

				return PERSISTED;
			} finally {
				active--;
			}
		});
}

const db = useTestDatabase();

async function seedArtworkPolicy(policy: "download" | "local_only" | "none", level: "path" | "library"): Promise<void> {
	const client = db.client();
	const [library] = await client
		.insert(schema.libraries)
		.values({ name: `Library ${policy} ${level}`, type: "movies", artworkPolicy: level === "library" ? policy : undefined })
		.returning({ id: schema.libraries.id });
	if (!library) throw new Error("Expected the library insert to return a row");

	await client.insert(schema.libraryPaths).values({
		libraryId: library.id,
		stableKey: `path-${policy}-${level}`,
		path: "/media",
		// NULL at path level inherits the library override; "inherit" is a value.
		artworkPolicy: level === "path" ? policy : undefined,
	});
}

function createService(config: ServiceConfig = {}) {
	const spies = {
		targetsFetched: [] as string[],
		downloads: [] as Array<{
			url: string;
			variant: string;
			imageType: string;
			target: { ownerStableKey: string; currentLocalPath?: string | undefined };
		}>,
		replaced: [] as Array<{ owner: string; stableKey: string }>,
		placedUploads: [] as Array<{ ownerStableKey: string; imageType: string; sourceHash: string }>,
		existenceChecks: [] as string[],
		deleted: [] as string[],
		removedManifests: [] as string[],
		localArtwork: [] as Array<{ sourcePath: string; variant: string; imageType: string; ownerStableKey: string }>,
		mediaPathLookups: [] as string[],
		adoptions: [] as string[],
		manifests: [] as Array<{ owner: string; imageType: string; stableKey: string }>,
		ownerKeyReads: [] as string[],
		seasonOwners: [] as Array<{ stableKey: string; imageId: string | null } | undefined>,
		episodeOwners: [] as Array<{ stableKey: string; imageId: string | null } | undefined>,
		maxConcurrentEncodes: 0,
	};
	const runEncode = createEncodeStage(config.encodeCap ?? 2, spies);
	const service = new ImageProcessingService({
		getMetadataTarget: (metadataId, type, ownerStableKey) => {
			spies.targetsFetched.push(`metadata:${metadataId}:${type}:${ownerStableKey ?? "unresolved"}`);

			return Promise.resolve({ ownerStableKey: `meta:${metadataId}`, currentLocalPath: config.currentLocalPath });
		},
		findMetadataOwnerKey: (metadataId) => {
			spies.ownerKeyReads.push(metadataId);

			return Promise.resolve(`meta:${metadataId}`);
		},
		replaceMetadataImage: async (metadataId, type, image) => {
			await config.onReplace?.(image);
			const error = config.replaceErrorFor?.(type);
			if (error) throw error;

			spies.replaced.push({ owner: metadataId, stableKey: image.stableKey });
		},
		getSeasonTarget: (metadataId, seasonId, owner) => {
			spies.targetsFetched.push(`season:${seasonId}`);
			spies.seasonOwners.push(owner);

			return Promise.resolve({ ownerStableKey: `season:${metadataId}:${seasonId}`, currentLocalPath: config.currentLocalPath });
		},
		replaceSeasonImage: (_metadataId, seasonId, image) => {
			spies.replaced.push({ owner: seasonId, stableKey: image.stableKey });

			return Promise.resolve();
		},
		getEpisodeTarget: (metadataId, episodeId, owner) => {
			spies.targetsFetched.push(`episode:${episodeId}`);
			spies.episodeOwners.push(owner);

			return Promise.resolve({ ownerStableKey: `episode:${metadataId}:${episodeId}`, currentLocalPath: config.currentLocalPath });
		},
		replaceEpisodeImage: (_metadataId, episodeId, image) => {
			spies.replaced.push({ owner: episodeId, stableKey: image.stableKey });

			return Promise.resolve();
		},
		getPersonTarget: (personId) => {
			spies.targetsFetched.push(`person:${personId}`);

			return Promise.resolve({ ownerStableKey: `person:${personId}`, currentLocalPath: config.currentLocalPath });
		},
		replacePersonImage: (personId, image) => {
			spies.replaced.push({ owner: personId, stableKey: image.stableKey });

			return Promise.resolve();
		},
		getProfileAvatarTarget: (profileId) => {
			spies.targetsFetched.push(`profile:${profileId}`);

			return Promise.resolve({ ownerStableKey: `profile:${profileId}` });
		},
		replaceProfileAvatar: (profileId, image) => Promise.resolve({ imageId: image.stableKey, avatarUrl: `/avatars/${profileId}` }),
		getLibraryTarget: (libraryId) => {
			spies.targetsFetched.push(`library:${libraryId}`);

			return Promise.resolve({ ownerStableKey: `library:${libraryId}` });
		},
		replaceLibraryImage: (libraryId, image) => {
			spies.replaced.push({ owner: libraryId, stableKey: image.stableKey });

			return Promise.resolve({ imageId: image.stableKey });
		},
		fileExists: (path) => {
			spies.existenceChecks.push(path);

			return Promise.resolve(config.fileExists ?? true);
		},
		deleteFile: (path) => deleteTestFile(spies, path),
		findMediaPathForMetadata: (metadataId) => {
			spies.mediaPathLookups.push(metadataId);

			return Promise.resolve(config.mediaPath);
		},
		getIoConcurrency: () => config.ioConcurrency ?? 16,
		downloadAndPrepare: createDownloadStub(config, spies, runEncode),
		placeAtStablePath: (localPath, source) => placeTestUpload(config, spies, localPath, source),
		prepareLocalArtwork: (sourcePath, target, variant, imageType, options) => {
			spies.localArtwork.push({ sourcePath, variant, imageType, ownerStableKey: target.ownerStableKey });
			options?.manifestBatch?.record(target.ownerStableKey, imageType, PERSISTED);

			return Promise.resolve(PERSISTED);
		},
		findAdoptableImage: (ownerStableKey, imageType) => {
			spies.adoptions.push(`${ownerStableKey}:${imageType}`);

			return Promise.resolve(config.adoptable);
		},
		recordManifest: (owner, imageType, image) => recordTestManifest(config, spies, owner, imageType, image),
		removeManifest: (owner, imageType, stableKey) => removeTestManifest(config, spies, owner, imageType, stableKey),
	});

	return { service, spies };
}

// Pinned timings for the decoupling tests: a 300 ms download and a 10 ms
// encode, 16 images, IO concurrency 16, encode (sharp) cap 2. Pipelined, the
// wall ideal is ~380 ms (downloads overlapped, then 16 × 10 ms of encodes
// through the cap of 2); coupled through the sharp cap it is ~2,480 ms.
async function runSlowDownloadBatch() {
	const { service, spies } = createService({ downloadDelayMs: 300, encodeDelayMs: 10, encodeCap: 2, ioConcurrency: 16 });
	const images = Array.from({ length: 16 }, (_, index) => ({ type: "poster" as const, url: `https://x/${index}.jpg` }));
	const startedAt = performance.now();

	await service.processMetadata("m1", images);

	return { elapsedMs: performance.now() - startedAt, spies };
}

describe("ImageProcessingService", () => {
	test("processSeason skips the download while the current poster still exists", async () => {
		const { service, spies } = createService({ currentLocalPath: "/images/posters/current.webp", fileExists: true });

		await service.processSeason({ metadataId: "m1", seasonId: "s1", imagesUrl: "https://x/poster.jpg" });

		expect(spies.existenceChecks).toEqual(["/images/posters/current.webp"]);
		expect(spies.downloads).toEqual([]);
		expect(spies.replaced).toEqual([]);
	});

	test("processSeason downloads and replaces when the current poster is missing", async () => {
		const { service, spies } = createService({ currentLocalPath: "/images/posters/current.webp", fileExists: false });

		await service.processSeason({ metadataId: "m1", seasonId: "s1", imagesUrl: "https://x/poster.jpg" });

		expect(spies.downloads).toEqual([
			{
				url: "https://x/poster.jpg",
				variant: "poster",
				imageType: "poster",
				target: { ownerStableKey: "season:m1:s1", currentLocalPath: "/images/posters/current.webp" },
			},
		]);
		expect(spies.replaced).toEqual([{ owner: "s1", stableKey: "v1:local:stable" }]);
	});

	test("processSeason relinks an owner from a manifest without downloading", async () => {
		const { service, spies } = createService({ adoptable: ADOPTED });

		await service.processSeason({ metadataId: "m1", seasonId: "s1", imagesUrl: "https://x/poster.jpg" });

		expect(spies.adoptions).toEqual(["season:m1:s1:poster"]);
		expect(spies.downloads).toEqual([]);
		expect(spies.replaced).toEqual([{ owner: "s1", stableKey: "v1:local:adopted" }]);
	});

	test("processSeason ignores the existing file when force is set", async () => {
		const { service, spies } = createService({ currentLocalPath: "/images/posters/current.webp", fileExists: true });

		await service.processSeason({ metadataId: "m1", seasonId: "s1", imagesUrl: "https://x/poster.jpg", force: true });

		expect(spies.existenceChecks).toEqual([]);
		expect(spies.downloads.map((download) => download.url)).toEqual(["https://x/poster.jpg"]);
	});

	test("processSeason without an image URL is a no-op", async () => {
		const { service, spies } = createService();

		await service.processSeason({ metadataId: "m1", seasonId: "s1", imagesUrl: "" });

		expect(spies.targetsFetched).toEqual([]);
		expect(spies.downloads).toEqual([]);
	});

	test("processEpisode downloads the episode still as a backdrop variant under the poster image type", async () => {
		const { service, spies } = createService();

		await service.processEpisode({ metadataId: "m1", episodeId: "e1", imagesUrl: "https://x/still.jpg" });

		expect(spies.downloads).toEqual([
			{
				url: "https://x/still.jpg",
				variant: "backdrop",
				imageType: "poster",
				target: { ownerStableKey: "episode:m1:e1", currentLocalPath: undefined },
			},
		]);
		expect(spies.replaced).toEqual([{ owner: "e1", stableKey: "v1:local:stable" }]);
	});

	test("processPerson stores the portrait under the profile image type", async () => {
		const { service, spies } = createService();

		await service.processPerson("p1", "https://x/portrait.jpg");

		expect(spies.downloads).toEqual([
			{
				url: "https://x/portrait.jpg",
				variant: "poster",
				imageType: "profile",
				target: { ownerStableKey: "person:p1", currentLocalPath: undefined },
			},
		]);
		expect(spies.replaced).toEqual([{ owner: "p1", stableKey: "v1:local:stable" }]);
	});

	test("processPerson without a URL is a no-op", async () => {
		const { service, spies } = createService();

		await service.processPerson("p1", "");

		expect(spies.targetsFetched).toEqual([]);
	});
});

describe("ImageProcessingService processMetadata", () => {
	test("processMetadata persists every URL-bearing image and skips blank entries", async () => {
		const { service, spies } = createService();

		await service.processMetadata("m1", [
			{ type: "poster", url: "https://x/poster.jpg" },
			{ type: "backdrop" },
			{ type: "backdrop", url: "https://x/backdrop.jpg" },
		]);

		expect(
			spies.downloads
				.toSorted((a, b) => a.url.localeCompare(b.url))
				.map((download) => ({
					url: download.url,
					variant: download.variant,
					imageType: download.imageType,
				})),
		).toEqual([
			{ url: "https://x/backdrop.jpg", variant: "backdrop", imageType: "backdrop" },
			{ url: "https://x/poster.jpg", variant: "poster", imageType: "poster" },
		]);
		expect(spies.replaced).toEqual([
			{ owner: "m1", stableKey: "v1:local:stable" },
			{ owner: "m1", stableKey: "v1:local:stable" },
		]);
	});

	test("a single dead provider URL does not abort the remaining metadata images", async () => {
		const { service, spies } = createService({ downloadErrorFor: (url) => (url.includes("dead") ? new Error("dead url") : undefined) });

		await service.processMetadata("m1", [
			{ type: "poster", url: "https://x/dead.jpg" },
			{ type: "backdrop", url: "https://x/alive.jpg" },
		]);

		expect(spies.downloads).toHaveLength(2);
		expect(spies.replaced).toEqual([{ owner: "m1", stableKey: "v1:local:stable" }]);
	});

	test("processMetadata overlaps slow downloads with encodes instead of serializing download plus encode per slot", async () => {
		const { elapsedMs, spies } = await runSlowDownloadBatch();

		// 1000 ms leaves >2.5x jitter headroom over the ~380 ms pipelined ideal
		// while staying far below the ~2,480 ms coupled serialization.
		expect(elapsedMs).toBeLessThan(1000);
		expect(spies.replaced).toHaveLength(16);
	});

	test("processMetadata never runs more encodes at once than the sharp cap while downloads run wide", async () => {
		const { spies } = await runSlowDownloadBatch();

		expect(spies.maxConcurrentEncodes).toBeLessThanOrEqual(2);
		expect(spies.replaced).toHaveLength(16);
	});

	test("processMetadata fails as an internal error when the signal is already aborted", async () => {
		const { service, spies } = createService();
		const controller = new AbortController();
		controller.abort();

		await expect(
			service.processMetadata("m1", [{ type: "poster", url: "https://x/poster.jpg" }], false, controller.signal),
		).rejects.toMatchObject({ category: "internal" });
		expect(spies.downloads).toEqual([]);
	});

	test("replaceProviderArtwork replaces only the provided paths without existence checks", async () => {
		const { service, spies } = createService();

		await service.replaceProviderArtwork("m1", { posterPath: "https://x/poster.jpg", backdropPath: null });

		expect(spies.downloads.map((download) => download.variant)).toEqual(["poster"]);
		expect(spies.downloads[0]?.target.ownerStableKey).toBe("meta:m1");
		expect(spies.existenceChecks).toEqual([]);
	});

	test("replaceMetadataImageWithUpload places the upload under the metadata owner key", async () => {
		const { service, spies } = createService();

		await service.replaceMetadataImageWithUpload("m1", "poster", UPLOADED);

		expect(spies.placedUploads).toEqual([{ ownerStableKey: "meta:m1", imageType: "poster", sourceHash: "upload-hash" }]);
		expect(spies.replaced).toEqual([{ owner: "m1", stableKey: "meta:m1:poster" }]);
		expect(spies.manifests).toEqual([{ owner: "meta:m1", imageType: "poster", stableKey: "meta:m1:poster" }]);
	});

	test("replaceProfileAvatarWithUpload returns the avatar URL from the repository", async () => {
		const { service, spies } = createService();

		const result = await service.replaceProfileAvatarWithUpload("prof1", UPLOADED);

		expect(result).toEqual({ imageId: "profile:prof1:avatar", avatarUrl: "/avatars/prof1" });
		expect(spies.placedUploads).toEqual([{ ownerStableKey: "profile:prof1", imageType: "avatar", sourceHash: "upload-hash" }]);
	});

	test("processSeason reads sidecar artwork from a local path instead of downloading", async () => {
		const { service, spies } = createService();

		await service.processSeason({ metadataId: "m1", seasonId: "s1", imagesUrl: "/media/Alien/season01-poster.jpg" });

		expect(spies.localArtwork).toEqual([
			{ sourcePath: "/media/Alien/season01-poster.jpg", variant: "poster", imageType: "poster", ownerStableKey: "season:m1:s1" },
		]);
		expect(spies.downloads).toEqual([]);
		expect(spies.replaced).toEqual([{ owner: "s1", stableKey: PERSISTED.stableKey }]);
	});
});

describe("ImageProcessingService owner batching", () => {
	test("processMetadata reads the owner row once for a poster, backdrop and logo batch", async () => {
		const { service, spies } = createService();

		await service.processMetadata("m1", [
			{ type: "poster", url: "https://x/poster.jpg" },
			{ type: "backdrop", url: "https://x/backdrop.jpg" },
			{ type: "logo", url: "https://x/logo.jpg" },
		]);

		expect(spies.ownerKeyReads).toEqual(["m1"]);
		expect(spies.targetsFetched.toSorted()).toEqual([
			"metadata:m1:backdrop:meta:m1",
			"metadata:m1:logo:meta:m1",
			"metadata:m1:poster:meta:m1",
		]);
	});

	test("processMetadata reads no owner row when every image is skipped", async () => {
		const { service, spies } = createService();

		await service.processMetadata("m1", [{ type: "poster" }, { type: "backdrop" }]);

		expect(spies.ownerKeyReads).toEqual([]);
		expect(spies.targetsFetched).toEqual([]);
	});

	test("processSeason and processEpisode reuse the owner rows the sync already loaded", async () => {
		const { service, spies } = createService();
		const seasonOwner = { stableKey: "season-stable-1", imageId: "img-season-1" };
		const episodeOwner = { stableKey: "episode-stable-1", imageId: "img-episode-1" };

		await service.processSeason({
			metadataId: "m1",
			seasonId: "s1",
			imagesUrl: "https://x/season.jpg",
			owner: seasonOwner,
			artworkPolicy: "download",
		});
		await service.processEpisode({
			metadataId: "m1",
			episodeId: "e1",
			imagesUrl: "https://x/e1.jpg",
			owner: episodeOwner,
			artworkPolicy: "download",
		});

		expect(spies.seasonOwners).toEqual([seasonOwner]);
		expect(spies.episodeOwners).toEqual([episodeOwner]);
	});
});

describe("ImageProcessingService provider artwork batching", () => {
	test("replaceProviderArtwork writes one manifest for poster, backdrop and logo", async () => {
		const { service, spies } = createService();

		await service.replaceProviderArtwork("provider-batch", {
			posterPath: "https://x/poster.jpg",
			backdropPath: "https://x/backdrop.jpg",
			logoPath: "https://x/logo.jpg",
		});

		// Bypassing the shared batch would leave the three per-image durable writes here.
		expect(spies.manifests).toEqual([]);
		const stored = await readImageManifest(serverConfig.paths.images, "meta:provider-batch");
		expect(stored?.entries.toSorted((a, b) => a.imageType.localeCompare(b.imageType))).toEqual([
			manifestEntryFor("backdrop"),
			manifestEntryFor("logo"),
			manifestEntryFor("poster"),
		]);
	});
});

describe("ImageProcessingService processMetadata batched manifest", () => {
	test("processMetadata writes one manifest naming every image it persisted", async () => {
		const { service, spies } = createService();

		await service.processMetadata("batch-ok", [
			{ type: "poster", url: "https://x/poster.jpg" },
			{ type: "backdrop", url: "https://x/backdrop.jpg" },
			{ type: "logo", url: "https://x/logo.jpg" },
		]);

		expect(spies.replaced).toHaveLength(3);
		const stored = await readImageManifest(serverConfig.paths.images, "meta:batch-ok");
		expect(stored?.entries.toSorted((a, b) => a.imageType.localeCompare(b.imageType))).toEqual([
			manifestEntryFor("backdrop"),
			manifestEntryFor("logo"),
			manifestEntryFor("poster"),
		]);
	});

	test("processMetadata names no manifest entry for a dead provider URL and keeps the surviving images", async () => {
		const { service, spies } = createService({ downloadErrorFor: (url) => (url.includes("dead") ? new Error("dead url") : undefined) });

		await service.processMetadata("batch-dead", [
			{ type: "poster", url: "https://x/dead.jpg" },
			{ type: "backdrop", url: "https://x/alive.jpg" },
			{ type: "logo", url: "https://x/logo.jpg" },
		]);

		expect(spies.replaced).toHaveLength(2);
		const stored = await readImageManifest(serverConfig.paths.images, "meta:batch-dead");
		expect(stored?.entries.toSorted((a, b) => a.imageType.localeCompare(b.imageType))).toEqual([
			manifestEntryFor("backdrop"),
			manifestEntryFor("logo"),
		]);
	});
});

describe("ImageProcessingService batched manifest failures", () => {
	test("processMetadata keeps the manifest entry when its database replace fails and still replaces the rest", async () => {
		const { service, spies } = createService({ replaceErrorFor: (type) => (type === "poster" ? new Error("row locked") : undefined) });

		await service.processMetadata("batch-replace-fail", [
			{ type: "poster", url: "https://x/poster.jpg" },
			{ type: "backdrop", url: "https://x/backdrop.jpg" },
		]);

		expect(spies.replaced).toEqual([{ owner: "batch-replace-fail", stableKey: "v1:local:stable" }]);
		const stored = await readImageManifest(serverConfig.paths.images, "meta:batch-replace-fail");
		expect(stored?.entries.toSorted((a, b) => a.imageType.localeCompare(b.imageType))).toEqual([
			manifestEntryFor("backdrop"),
			manifestEntryFor("poster"),
		]);
	});

	test("processMetadata keeps one manifest entry when a title lists the same slot twice", async () => {
		const { service, spies } = createService();

		await service.processMetadata("batch-dupe", [
			{ type: "poster", url: "https://x/poster-a.jpg" },
			{ type: "poster", url: "https://x/poster-b.jpg" },
		]);

		expect(spies.replaced).toHaveLength(2);
		const stored = await readImageManifest(serverConfig.paths.images, "meta:batch-dupe");
		expect(stored?.entries).toEqual([manifestEntryFor("poster")]);
	});
});

describe("ImageProcessingService library artwork policy", () => {
	test("none skips every provider artwork download and leaves existing artwork untouched", async () => {
		await seedArtworkPolicy("none", "path");
		const { service, spies } = createService({ mediaPath: "/media/movie.mkv", currentLocalPath: "/images/poster.webp" });

		await service.processMetadata("m1", [{ type: "poster", url: "https://x/poster.jpg" }]);

		expect(spies.downloads).toEqual([]);
		expect(spies.existenceChecks).toEqual([]);
		expect(spies.replaced).toEqual([]);
	});

	test("local_only keeps local sidecar artwork but never fetches a provider URL", async () => {
		await seedArtworkPolicy("local_only", "path");
		const { service, spies } = createService({ mediaPath: "/media/movie.mkv" });

		await service.processMetadata("m1", [
			{ type: "poster", url: "https://x/poster.jpg" },
			{ type: "backdrop", url: "/media/Alien/backdrop.jpg" },
			{ type: "logo", url: "https://x/logo.jpg" },
		]);

		expect(spies.downloads).toEqual([]);
		expect(spies.localArtwork).toEqual([
			{ sourcePath: "/media/Alien/backdrop.jpg", variant: "backdrop", imageType: "backdrop", ownerStableKey: "meta:m1" },
		]);
		expect(spies.replaced).toEqual([{ owner: "m1", stableKey: PERSISTED.stableKey }]);
	});

	test("a library-level none policy skips a season's provider artwork", async () => {
		await seedArtworkPolicy("none", "library");
		const { service, spies } = createService({ mediaPath: "/media/movie.mkv" });

		await service.processSeason({ metadataId: "m1", seasonId: "s1", imagesUrl: "https://x/season.jpg" });

		expect(spies.targetsFetched).toEqual([]);
		expect(spies.downloads).toEqual([]);
		expect(spies.replaced).toEqual([]);
	});

	test("download keeps fetching provider artwork when the library opts in", async () => {
		await seedArtworkPolicy("download", "path");
		const { service, spies } = createService({ mediaPath: "/media/movie.mkv" });

		await service.replaceProviderArtwork("m1", { posterPath: "https://x/poster.jpg" });

		expect(spies.downloads.map((download) => download.url)).toEqual(["https://x/poster.jpg"]);
	});
});

describe("ImageProcessingService threaded artwork policy", () => {
	test("a season-and-episode batch resolves the artwork policy once for the whole batch", async () => {
		await seedArtworkPolicy("download", "path");
		const { service, spies } = createService({ mediaPath: "/media/movie.mkv" });

		const artworkPolicy = await service.resolveArtworkPolicyForMetadata("m1");
		await service.processSeason({ metadataId: "m1", seasonId: "s1", imagesUrl: "https://x/season.jpg", artworkPolicy });
		await service.processEpisode({ metadataId: "m1", episodeId: "e1", imagesUrl: "https://x/e1.jpg", artworkPolicy });
		await service.processEpisode({ metadataId: "m1", episodeId: "e2", imagesUrl: "https://x/e2.jpg", artworkPolicy });

		expect(artworkPolicy).toBe("download");
		expect(spies.mediaPathLookups).toEqual(["m1"]);
		expect(spies.downloads.map((download) => download.url)).toEqual(["https://x/season.jpg", "https://x/e1.jpg", "https://x/e2.jpg"]);
		expect(spies.replaced).toEqual([
			{ owner: "s1", stableKey: "v1:local:stable" },
			{ owner: "e1", stableKey: "v1:local:stable" },
			{ owner: "e2", stableKey: "v1:local:stable" },
		]);
	});

	test("a threaded none policy skips every provider artwork item in the batch", async () => {
		const { service, spies } = createService({ mediaPath: "/media/movie.mkv" });

		await service.processSeason({ metadataId: "m1", seasonId: "s1", imagesUrl: "https://x/season.jpg", artworkPolicy: "none" });
		await service.processEpisode({ metadataId: "m1", episodeId: "e1", imagesUrl: "https://x/e1.jpg", artworkPolicy: "none" });

		expect(spies.mediaPathLookups).toEqual([]);
		expect(spies.downloads).toEqual([]);
		expect(spies.localArtwork).toEqual([]);
		expect(spies.replaced).toEqual([]);
	});

	test("a threaded local_only policy keeps local batch artwork and skips provider URLs", async () => {
		const { service, spies } = createService({ mediaPath: "/media/movie.mkv" });

		await service.processSeason({ metadataId: "m1", seasonId: "s1", imagesUrl: "https://x/season.jpg", artworkPolicy: "local_only" });
		await service.processEpisode({ metadataId: "m1", episodeId: "e1", imagesUrl: "/media/e1.jpg", artworkPolicy: "local_only" });

		expect(spies.mediaPathLookups).toEqual([]);
		expect(spies.downloads).toEqual([]);
		expect(spies.localArtwork).toEqual([
			{ sourcePath: "/media/e1.jpg", variant: "backdrop", imageType: "poster", ownerStableKey: "episode:m1:e1" },
		]);
		expect(spies.replaced).toEqual([{ owner: "e1", stableKey: "v1:local:stable" }]);
	});

	test("a batch keeps its resolved artwork policy after the library policy changes mid-batch", async () => {
		await seedArtworkPolicy("download", "path");
		const { service, spies } = createService({ mediaPath: "/media/movie.mkv" });
		const artworkPolicy = await service.resolveArtworkPolicyForMetadata("m1");

		await db.client().update(schema.libraryPaths).set({ artworkPolicy: "none" });
		await service.processEpisode({ metadataId: "m1", episodeId: "e1", imagesUrl: "https://x/e1.jpg", artworkPolicy });
		await service.processEpisode({ metadataId: "m1", episodeId: "e2", imagesUrl: "https://x/e2.jpg" });

		expect(spies.downloads.map((download) => download.url)).toEqual(["https://x/e1.jpg"]);
		expect(spies.replaced).toEqual([{ owner: "e1", stableKey: "v1:local:stable" }]);
		expect(spies.mediaPathLookups).toEqual(["m1", "m1"]);
	});

	test("single episode calls without a threaded policy resolve the artwork policy per call", async () => {
		await seedArtworkPolicy("download", "path");
		const { service, spies } = createService({ mediaPath: "/media/movie.mkv" });

		await service.processEpisode({ metadataId: "m1", episodeId: "e1", imagesUrl: "https://x/e1.jpg" });
		await service.processEpisode({ metadataId: "m1", episodeId: "e2", imagesUrl: "https://x/e2.jpg" });

		expect(spies.mediaPathLookups).toEqual(["m1", "m1"]);
		expect(spies.downloads.map((download) => download.url)).toEqual(["https://x/e1.jpg", "https://x/e2.jpg"]);
		expect(spies.replaced).toEqual([
			{ owner: "e1", stableKey: "v1:local:stable" },
			{ owner: "e2", stableKey: "v1:local:stable" },
		]);
	});

	test("a threaded episode whose download fails reports an internal error and replaces nothing", async () => {
		const { service, spies } = createService({ downloadErrorFor: (url) => (url.includes("dead") ? new Error("dead url") : undefined) });

		await expect(
			service.processEpisode({ metadataId: "m1", episodeId: "e1", imagesUrl: "https://x/dead.jpg", artworkPolicy: "download" }),
		).rejects.toMatchObject({ category: "internal" });

		expect(spies.mediaPathLookups).toEqual([]);
		expect(spies.downloads.map((download) => download.url)).toEqual(["https://x/dead.jpg"]);
		expect(spies.replaced).toEqual([]);
	});

	test("an episode without an image URL resolves no artwork policy", async () => {
		const { service, spies } = createService({ mediaPath: "/media/movie.mkv" });

		await service.processEpisode({ metadataId: "m1", episodeId: "e1", imagesUrl: "" });

		expect(spies.mediaPathLookups).toEqual([]);
		expect(spies.downloads).toEqual([]);
		expect(spies.replaced).toEqual([]);
	});
});

const REPLACE_FAILURE = () => new Error("database down");

/** A fresh upload root with the temp upload written; every file goes afterwards. */
async function withUploadRoot(
	prefix: string,
	run: (paths: { stableRoot: string; manifestRoot: string; tempPath: string }) => Promise<void>,
): Promise<void> {
	const root = await mkdtemp(join(tmpdir(), prefix));
	const stableRoot = join(root, "posters");
	const manifestRoot = join(root, "images");
	const tempPath = join(root, "upload.webp");
	await writeFile(tempPath, "upload-bytes");
	try {
		await run({ stableRoot, manifestRoot, tempPath });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

async function expectUploadFailure(service: ImageProcessingService, tempPath: string): Promise<void> {
	await expect(service.replaceMetadataImageWithUpload("m1", "poster", { ...UPLOADED, localPath: tempPath })).rejects.toMatchObject({
		category: "internal",
	});
}

describe("ImageProcessingService upload failure cleanup", () => {
	test("replaceMetadataImageWithUpload removes the moved stable-path file and manifest entry when the replace fails", async () => {
		await withUploadRoot("rv-image-upload-", async ({ stableRoot, manifestRoot, tempPath }) => {
			const { service } = createService({ replaceErrorFor: REPLACE_FAILURE, stableRoot, manifestRoot });

			await expectUploadFailure(service, tempPath);

			expect(await Bun.file(join(stableRoot, "poster.webp")).exists()).toBe(false);
			expect((await readImageManifest(manifestRoot, "meta:m1"))?.entries ?? []).toEqual([]);
		});
	});

	test("keeps a newer upload's manifest entry and blob when an earlier upload's replace fails", async () => {
		await withUploadRoot("rv-image-upload-race-", async ({ stableRoot, manifestRoot, tempPath }) => {
			const newerPath = join(stableRoot, "poster-newer.webp");
			await mkdir(stableRoot, { recursive: true });
			await writeFile(newerPath, "newer-bytes");
			const { service } = createService({
				replaceErrorFor: REPLACE_FAILURE,
				stableRoot,
				manifestRoot,
				onReplace: async () => {
					await recordImageManifest(
						"meta:m1",
						"poster",
						{ ...PERSISTED, localPath: newerPath, stableKey: "v1:local:newer", sourceHash: "newer-hash" },
						manifestRoot,
					);
				},
			});

			await expectUploadFailure(service, tempPath);

			expect((await readImageManifest(manifestRoot, "meta:m1"))?.entries).toEqual([
				expect.objectContaining({ imageType: "poster", stableKey: "v1:local:newer", localPath: newerPath }),
			]);
			expect(await Bun.file(newerPath).text()).toBe("newer-bytes");
		});
	});

	test("leaves an existing stable blob and its manifest entry in place when a failed upload reused it", async () => {
		await withUploadRoot("rv-image-upload-reuse-", async ({ stableRoot, manifestRoot, tempPath }) => {
			const stablePath = join(stableRoot, "poster.webp");
			await mkdir(stableRoot, { recursive: true });
			await writeFile(stablePath, "existing-bytes");
			await recordImageManifest("meta:m1", "poster", { ...PERSISTED, localPath: stablePath, stableKey: "meta:m1:poster" }, manifestRoot);
			const { service } = createService({ replaceErrorFor: REPLACE_FAILURE, stableRoot, manifestRoot });

			await expectUploadFailure(service, tempPath);

			expect(await Bun.file(stablePath).text()).toBe("existing-bytes");
			expect((await readImageManifest(manifestRoot, "meta:m1"))?.entries).toEqual([
				expect.objectContaining({ imageType: "poster", stableKey: "meta:m1:poster", localPath: stablePath }),
			]);
		});
	});

	test("keeps an existing stable blob when a manifest write fails after an upload reused it", async () => {
		await withUploadRoot("rv-image-upload-manifest-", async ({ stableRoot, tempPath }) => {
			const stablePath = join(stableRoot, "poster.webp");
			await mkdir(stableRoot, { recursive: true });
			await writeFile(stablePath, "existing-bytes");
			const { service } = createService({ recordManifestError: true, stableRoot });

			await expectUploadFailure(service, tempPath);

			expect(await Bun.file(stablePath).text()).toBe("existing-bytes");
		});
	});
});

describe("ImageProcessingService default media path lookup", () => {
	test("a title without files takes the download artwork policy", async () => {
		expect(await imageProcessingService.resolveArtworkPolicyForMetadata("title-without-files")).toBe("download");
	});

	test("a title whose first file sits under a none path takes the none policy even when a lower path sits elsewhere", async () => {
		await seedArtworkPolicy("none", "path");
		const firstId = await insertMovieMediaFile(db.client(), "/media/first.mkv", "artwork-first-title");
		const [base] = await db.client().select().from(schema.mediaFiles).where(eq(schema.mediaFiles.id, firstId));
		if (!base) throw new Error("Expected the fixture to insert a media file");
		await db.client().insert(schema.mediaFiles).values({
			libraryId: base.libraryId,
			metadataId: "artwork-first-title",
			movieId: base.movieId,
			filePath: "/aaa/second.mkv",
			fileName: "second.mkv",
		});

		expect(await imageProcessingService.resolveArtworkPolicyForMetadata("artwork-first-title")).toBe("none");
	});
});
