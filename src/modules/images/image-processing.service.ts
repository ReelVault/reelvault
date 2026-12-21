import { isAbsolute } from "node:path";

import { systemResourcesService } from "@/config/system-resources.service";
import { type ImageOwnerTarget, imageRepository, type PersistedImageInput } from "@/repositories/images/images.repository";
import type { ImageOwnerRef } from "@/repositories/images/images.types";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { findAdoptableImage } from "@/services/images/image-adoption.service";
import { ImageManifestBatch, recordImageManifest, removeImageManifestEntry } from "@/services/images/image-manifest.utils";
import { resolveArtworkPolicy } from "@/services/policies/library-policy.service";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { errorMessage } from "@/utils/errors/domain.errors";
import { deleteFile, fileExists } from "@/utils/filesystem/file.utils";
import type { CatalogImageType } from "@/utils/images/image-storage.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { BatchGarbageCollector } from "@/utils/memory/mem.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import type { UploadedImage } from "./image-upload.service";
import { type ImageDownloadPipeline, imageDownloadPipeline } from "./processing/image-download.pipeline";

/** One artwork a provider or sidecar offers for a metadata entry. */
export interface ImageProcess {
	url?: string | undefined;
	type: CatalogImageType;
}

type ArtworkPolicy = Awaited<ReturnType<typeof resolveArtworkPolicy>>;

/**
 * One owner's in-flight artwork batch: manifest entries collected as each
 * image lands, and the database replaces deferred until the manifest names
 * every blob — the same manifest-before-row order the per-image path keeps,
 * with one durable manifest write instead of one per image.
 */
interface OwnerImageBatch {
	manifest: ImageManifestBatch;
	replaces: Array<{ imageType: string; replace: () => Promise<void> }>;
}

interface ServiceDependencies {
	getMetadataTarget: (metadataId: string, type: CatalogImageType, ownerStableKey?: string) => Promise<ImageOwnerTarget>;
	findMetadataOwnerKey: (metadataId: string) => Promise<string>;
	replaceMetadataImage: (metadataId: string, type: CatalogImageType, image: PersistedImageInput) => Promise<void>;
	getSeasonTarget: (metadataId: string, seasonId: string, owner?: ImageOwnerRef) => Promise<ImageOwnerTarget>;
	replaceSeasonImage: (metadataId: string, seasonId: string, image: PersistedImageInput) => Promise<void>;
	getEpisodeTarget: (metadataId: string, episodeId: string, owner?: ImageOwnerRef) => Promise<ImageOwnerTarget>;
	replaceEpisodeImage: (metadataId: string, episodeId: string, image: PersistedImageInput) => Promise<void>;
	getPersonTarget: (personId: string) => Promise<ImageOwnerTarget>;
	replacePersonImage: (personId: string, image: PersistedImageInput) => Promise<void>;
	getProfileAvatarTarget: (profileId: string) => Promise<ImageOwnerTarget>;
	replaceProfileAvatar: (profileId: string, image: PersistedImageInput) => Promise<{ imageId: string; avatarUrl: string }>;
	getLibraryTarget: (libraryId: string) => Promise<ImageOwnerTarget>;
	replaceLibraryImage: (libraryId: string, image: PersistedImageInput) => Promise<{ imageId: string }>;
	fileExists: (path: string) => Promise<boolean>;
	deleteFile: (path: string) => Promise<boolean>;
	/** One bounded lookup per operation: the title's media path locates its library policy. */
	findMediaPathForMetadata: (metadataId: string) => Promise<string | undefined>;
	getIoConcurrency: () => number;
	downloadAndPrepare: ImageDownloadPipeline["downloadAndPrepare"];
	prepareLocalArtwork: ImageDownloadPipeline["prepareLocalArtwork"];
	placeAtStablePath: ImageDownloadPipeline["placeAtStablePath"];
	findAdoptableImage: (ownerStableKey: string, imageType: string) => Promise<PersistedImageInput | undefined>;
	recordManifest: (ownerStableKey: string, imageType: string, image: PersistedImageInput) => Promise<void>;
	removeManifest: (ownerStableKey: string, imageType: string, stableKey: string) => Promise<boolean>;
}

/** A persisted image plus whether this upload created its stable blob; reusing an existing blob owns nothing to clean up. */
type PersistedOwnerImage = PersistedImageInput & { readonly created?: boolean };

const defaultDependencies: ServiceDependencies = {
	getMetadataTarget: (metadataId, type, ownerStableKey) => imageRepository.getMetadataTarget(metadataId, type, ownerStableKey),
	findMetadataOwnerKey: (metadataId) => imageRepository.findMetadataOwnerKey(metadataId),
	replaceMetadataImage: (metadataId, type, image) => imageRepository.replaceMetadataImage(metadataId, type, image),
	getSeasonTarget: (metadataId, seasonId, owner) => imageRepository.getSeasonTarget(metadataId, seasonId, owner),
	replaceSeasonImage: (metadataId, seasonId, image) => imageRepository.replaceSeasonImage(metadataId, seasonId, image),
	getEpisodeTarget: (metadataId, episodeId, owner) => imageRepository.getEpisodeTarget(metadataId, episodeId, owner),
	replaceEpisodeImage: (metadataId, episodeId, image) => imageRepository.replaceEpisodeImage(metadataId, episodeId, image),
	getPersonTarget: (personId) => imageRepository.getPersonTarget(personId),
	replacePersonImage: (personId, image) => imageRepository.replacePersonImage(personId, image),
	getProfileAvatarTarget: (profileId) => imageRepository.getProfileAvatarTarget(profileId),
	replaceProfileAvatar: (profileId, image) => imageRepository.replaceProfileAvatar(profileId, image),
	getLibraryTarget: (libraryId) => imageRepository.getLibraryTarget(libraryId),
	replaceLibraryImage: (libraryId, image) => imageRepository.replaceLibraryImage(libraryId, image),
	fileExists: (path) => fileExists(path),
	deleteFile: (path) => deleteFile(path),
	findMediaPathForMetadata: async (metadataId) => await mediaRepository.findFirstFilePathByMetadataId(metadataId),
	getIoConcurrency: () => systemResourcesService.getIoConcurrency(),
	downloadAndPrepare: (url, target, variant, imageType, options) =>
		imageDownloadPipeline.downloadAndPrepare(url, target, variant, imageType, options),
	prepareLocalArtwork: (sourcePath, target, variant, imageType, options) =>
		imageDownloadPipeline.prepareLocalArtwork(sourcePath, target, variant, imageType, options),
	placeAtStablePath: (localPath, source) => imageDownloadPipeline.placeAtStablePath(localPath, source),
	findAdoptableImage: (ownerStableKey, imageType) => findAdoptableImage(ownerStableKey, imageType),
	recordManifest: (ownerStableKey, imageType, image) => recordImageManifest(ownerStableKey, imageType, image),
	removeManifest: (ownerStableKey, imageType, stableKey) => removeImageManifestEntry(ownerStableKey, imageType, stableKey),
};

/** Provider URLs need a `download` policy; local sidecar art survives `local_only`. */
function artworkAllowed(policy: ArtworkPolicy, url: string): boolean {
	if (policy === "none") return false;
	if (policy === "local_only") return isAbsolute(url);

	return true;
}

export class ImageProcessingService {
	readonly serviceName = "ImageProcessingService";
	readonly logger = createLogger("ImageProcessingService");

	private readonly gc = new BatchGarbageCollector();
	private readonly dependencies: ServiceDependencies;

	constructor(dependencies: ServiceDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	async processMetadata(metadataId: string, images: ImageProcess[], force = false, signal?: AbortSignal) {
		return await runSafely(
			this,
			"processMetadata",
			async () => {
				// One policy resolution for the whole batch. Skipping leaves any
				// already-persisted artwork in place; nothing is deleted.
				const policy = await this.resolveArtworkPolicyForMetadata(metadataId);
				const batch: OwnerImageBatch = { manifest: new ImageManifestBatch(), replaces: [] };
				// One owner row per batch: poster, backdrop and logo share it, and the
				// first task that needs it reads it for the rest. Lazy, so a batch
				// that skips every image reads nothing.
				let ownerKey: Promise<string> | undefined;
				const metadataOwnerKey = () => (ownerKey ??= this.dependencies.findMetadataOwnerKey(metadataId));
				try {
					await mapConcurrent(
						images,
						// Downloads are network/file IO, not CPU work: bound them by the IO
						// budget (which also bounds in-flight temp files) and let the sharp
						// semaphore inside sharp.actions bound the encodes alone.
						this.dependencies.getIoConcurrency,
						async (image) => {
							throwIfAborted(signal);
							if (!(image.url && artworkAllowed(policy, image.url))) return;

							// A single dead provider URL must not abort the batch — the other
							// images are still valid and get persisted.
							try {
								await this.syncOwnerImage({
									url: image.url,
									force,
									variant: image.type,
									imageType: image.type,
									signal,
									batch,
									fetchTarget: async () => {
										const ownerStableKey = await metadataOwnerKey();
										return await this.dependencies.getMetadataTarget(metadataId, image.type, ownerStableKey);
									},
									replace: (persisted) => this.dependencies.replaceMetadataImage(metadataId, image.type, persisted),
								});
							} catch (error) {
								if (signal?.aborted) throw error;

								this.logger.warn("Metadata image failed — skipping it, continuing with the rest", {
									metadataId,
									imageType: image.type,
									error: errorMessage(error),
								});
							}
						},
						signal,
					);
				} finally {
					// One manifest write for the whole title, then the deferred rows:
					// a failure inside the batch only lost its own image, exactly as
					// when each image recorded and replaced on its own.
					await this.flushOwnerImageBatch(metadataId, batch);
				}
			},
			{ logContext: { metadataId } },
		);
	}

	async replaceMetadataImage(metadataId: string, type: CatalogImageType, url: string, signal?: AbortSignal, batch?: OwnerImageBatch) {
		return await runSafely(
			this,
			"replaceMetadataImage",
			() =>
				this.persistOwnerImage({
					signal,
					fetchTarget: () => this.dependencies.getMetadataTarget(metadataId, type),
					// A single request-path replacement takes the sharp priority lane.
					persist: (target) =>
						this.dependencies.downloadAndPrepare(url, { ...target, currentLocalPath: undefined }, type, type, {
							signal,
							priority: true,
							manifestBatch: batch?.manifest,
						}),
					replace: (persisted) => this.replaceOrDeferMetadataImage(batch, metadataId, type, persisted),
					collectGarbage: batch === undefined,
				}),
			{ logContext: { metadataId, type } },
		);
	}

	/** Replaces poster, backdrop and logo from a provider result, skipping absent paths. */
	async replaceProviderArtwork(
		metadataId: string,
		artwork: { posterPath?: string | null | undefined; backdropPath?: string | null | undefined; logoPath?: string | null | undefined },
		signal?: AbortSignal,
	): Promise<void> {
		if ((await this.resolveArtworkPolicyForMetadata(metadataId)) !== "download") return;

		// One manifest write for every provided slot; each row replace waits for it.
		const batch: OwnerImageBatch = { manifest: new ImageManifestBatch(), replaces: [] };
		const failures: unknown[] = [];
		const replaceOne = async (type: CatalogImageType, url: string | null | undefined) => {
			if (!url) return;
			try {
				await this.replaceMetadataImage(metadataId, type, url, signal, batch);
			} catch (error) {
				if (signal?.aborted) throw error;

				failures.push(error);
			}
		};

		try {
			await Promise.all([
				replaceOne("poster", artwork.posterPath),
				replaceOne("backdrop", artwork.backdropPath),
				replaceOne("logo", artwork.logoPath),
			]);
		} finally {
			// The manifest names every blob before any of the deferred rows is replaced;
			// a failure only lost its own image, as when each image replaced on its own.
			failures.push(...(await this.flushOwnerImageBatch(metadataId, batch)));
		}
		if (failures.length > 0) throw failures[0];
	}

	async replaceMetadataImageWithUpload(metadataId: string, type: CatalogImageType, uploaded: UploadedImage) {
		return await runSafely(
			this,
			"replaceMetadataImageWithUpload",
			() =>
				this.persistOwnerImage({
					fetchTarget: () => this.dependencies.getMetadataTarget(metadataId, type),
					persist: (target) => this.prepareUpload(uploaded, target, type),
					replace: (persisted) => this.dependencies.replaceMetadataImage(metadataId, type, persisted),
					uploadedTempPath: uploaded.localPath,
					uploadedImageType: type,
				}),
			{ logContext: { metadataId, type } },
		);
	}

	/** Downloads a remote avatar URL through the same persist path as uploads (avatar variant, square 512). */
	async replaceProfileAvatarFromUrl(profileId: string, url: string): Promise<{ imageId: string; avatarUrl: string }> {
		return await runSafely(
			this,
			"replaceProfileAvatarFromUrl",
			() =>
				this.persistOwnerImage({
					fetchTarget: () => this.dependencies.getProfileAvatarTarget(profileId),
					persist: (target) => this.dependencies.downloadAndPrepare(url, target, "avatar", "avatar", { priority: true }),
					replace: (persisted) => this.dependencies.replaceProfileAvatar(profileId, persisted),
				}),
			{ logContext: { profileId } },
		);
	}

	async replaceProfileAvatarWithUpload(profileId: string, uploaded: UploadedImage): Promise<{ imageId: string; avatarUrl: string }> {
		return await runSafely(
			this,
			"replaceProfileAvatarWithUpload",
			() =>
				this.persistOwnerImage({
					fetchTarget: () => this.dependencies.getProfileAvatarTarget(profileId),
					persist: (target) => this.prepareUpload(uploaded, target, "avatar"),
					replace: (persisted) => this.dependencies.replaceProfileAvatar(profileId, persisted),
					uploadedTempPath: uploaded.localPath,
					uploadedImageType: "avatar",
				}),
			{ logContext: { profileId } },
		);
	}

	/** Library images keep their own aspect ratio; only the stored size is bounded. */
	async replaceLibraryImageWithUpload(libraryId: string, uploaded: UploadedImage): Promise<{ imageId: string }> {
		return await runSafely(
			this,
			"replaceLibraryImageWithUpload",
			() =>
				this.persistOwnerImage({
					fetchTarget: () => this.dependencies.getLibraryTarget(libraryId),
					persist: (target) => this.prepareUpload(uploaded, target, "library"),
					replace: (persisted) => this.dependencies.replaceLibraryImage(libraryId, persisted),
					uploadedTempPath: uploaded.localPath,
					uploadedImageType: "library",
				}),
			{ logContext: { libraryId } },
		);
	}

	async processSeason(
		input: {
			metadataId: string;
			seasonId: string;
			imagesUrl: string;
			force?: boolean | undefined;
			artworkPolicy?: ArtworkPolicy | undefined;
			/** The season row the caller already loaded; without it the target re-reads it. */
			owner?: ImageOwnerRef | undefined;
		},
		signal?: AbortSignal,
	) {
		if (!input.imagesUrl) return;

		return await runSafely(
			this,
			"processSeason",
			async () => {
				const policy = input.artworkPolicy ?? (await this.resolveArtworkPolicyForMetadata(input.metadataId));
				if (!artworkAllowed(policy, input.imagesUrl)) return;

				await this.syncOwnerImage({
					url: input.imagesUrl,
					force: input.force === true,
					variant: "poster",
					imageType: "poster",
					signal,
					fetchTarget: () => this.dependencies.getSeasonTarget(input.metadataId, input.seasonId, input.owner),
					replace: (persisted) => this.dependencies.replaceSeasonImage(input.metadataId, input.seasonId, persisted),
				});
			},
			{ logContext: { seasonId: input.seasonId } },
		);
	}

	async processEpisode(
		input: {
			metadataId: string;
			episodeId: string;
			imagesUrl: string;
			force?: boolean | undefined;
			artworkPolicy?: ArtworkPolicy | undefined;
			/** The episode row the caller already loaded; without it the target re-reads it. */
			owner?: ImageOwnerRef | undefined;
		},
		signal?: AbortSignal,
	) {
		if (!input.imagesUrl) return;

		return await runSafely(
			this,
			"processEpisode",
			async () => {
				const policy = input.artworkPolicy ?? (await this.resolveArtworkPolicyForMetadata(input.metadataId));
				if (!artworkAllowed(policy, input.imagesUrl)) return;

				await this.syncOwnerImage({
					url: input.imagesUrl,
					force: input.force === true,
					variant: "backdrop",
					imageType: "poster",
					signal,
					fetchTarget: () => this.dependencies.getEpisodeTarget(input.metadataId, input.episodeId, input.owner),
					replace: (persisted) => this.dependencies.replaceEpisodeImage(input.metadataId, input.episodeId, persisted),
				});
			},
			{ logContext: { episodeId: input.episodeId } },
		);
	}

	async processPerson(personId: string, imagesUrl: string, force = false, signal?: AbortSignal) {
		if (!imagesUrl) return;

		return await runSafely(
			this,
			"processPerson",
			async () => {
				await this.syncOwnerImage({
					url: imagesUrl,
					force,
					variant: "poster",
					imageType: "profile",
					signal,
					fetchTarget: () => this.dependencies.getPersonTarget(personId),
					replace: (persisted) => this.dependencies.replacePersonImage(personId, persisted),
				});
			},
			{ logContext: { personId } },
		);
	}

	/**
	 * The artwork policy for one metadata batch: one media-path lookup and one
	 * active-library-paths load. Batch callers resolve it once and pass the
	 * snapshot to every per-item task, so a policy change mid-batch applies to
	 * the next batch, not the next item; single-item callers omit the threaded
	 * value and resolve fresh here. No media path means no override.
	 */
	async resolveArtworkPolicyForMetadata(metadataId: string): Promise<ArtworkPolicy> {
		const filePath = await this.dependencies.findMediaPathForMetadata(metadataId);
		if (!filePath) return "download";

		return await resolveArtworkPolicy(filePath);
	}

	/** Inside an open batch the row replace waits for the single manifest flush; alone it runs now. */
	private async replaceOrDeferMetadataImage(
		batch: OwnerImageBatch | undefined,
		metadataId: string,
		type: CatalogImageType,
		persisted: PersistedImageInput,
	): Promise<void> {
		if (!batch) {
			await this.dependencies.replaceMetadataImage(metadataId, type, persisted);

			return;
		}

		batch.replaces.push({ imageType: type, replace: () => this.dependencies.replaceMetadataImage(metadataId, type, persisted) });
	}

	/** Fetches the owner target, persists one image and hands it to the owner
	 * repository; `collectGarbage` mirrors the callers that tick the batch GC. */
	private async persistOwnerImage<T>({
		signal,
		fetchTarget,
		persist,
		replace,
		collectGarbage = false,
		uploadedTempPath,
		uploadedImageType,
	}: {
		signal?: AbortSignal | undefined;
		fetchTarget: () => Promise<ImageOwnerTarget>;
		persist: (target: ImageOwnerTarget) => Promise<PersistedOwnerImage>;
		replace: (persisted: PersistedImageInput) => Promise<T>;
		collectGarbage?: boolean | undefined;
		/** The uploaded temp file; removed whatever happens after the stable-path move. */
		uploadedTempPath?: string | undefined;
		/** The image slot of an upload, removed with its stable path and manifest entry if the replace fails. */
		uploadedImageType?: string | undefined;
	}): Promise<T> {
		throwIfAborted(signal);
		let persisted: PersistedOwnerImage | undefined;
		let ownerStableKey: string | undefined;
		try {
			const target = await fetchTarget();
			ownerStableKey = target.ownerStableKey;
			persisted = await persist(target);
			const result = await replace(persisted);
			if (collectGarbage) this.gc.tick();

			return result;
		} catch (error) {
			// Only a blob this upload created can be cleaned up: a reused stable
			// path may serve another row. Its manifest entry goes only while it
			// still names this upload — a newer upload for the slot keeps its own.
			if (persisted?.created === true && ownerStableKey !== undefined && uploadedImageType !== undefined) {
				const entryRemoved = await this.dependencies.removeManifest(ownerStableKey, uploadedImageType, persisted.stableKey);
				if (entryRemoved) await this.dependencies.deleteFile(persisted.localPath);
			}
			throw error;
		} finally {
			if (uploadedTempPath !== undefined) await this.dependencies.deleteFile(uploadedTempPath);
		}
	}

	private async syncOwnerImage({
		url,
		force,
		variant,
		imageType,
		signal,
		batch,
		fetchTarget,
		replace,
	}: {
		url: string;
		force: boolean;
		variant: CatalogImageType;
		imageType: string;
		signal?: AbortSignal | undefined;
		/** When set, the manifest entry is collected and the row replace deferred to the batch flush. */
		batch?: OwnerImageBatch | undefined;
		fetchTarget: () => Promise<ImageOwnerTarget>;
		replace: (persisted: PersistedImageInput) => Promise<void>;
	}): Promise<void> {
		throwIfAborted(signal);
		const target = await fetchTarget();
		if (!force && target.currentLocalPath && (await this.dependencies.fileExists(target.currentLocalPath))) return;

		// A fresh database has no path yet, but the artwork can still be on disk.
		// Relink it from its manifest instead of asking the provider again.
		if (!target.currentLocalPath) {
			const adoptable = await this.dependencies.findAdoptableImage(target.ownerStableKey, imageType);
			if (adoptable) {
				await replace(adoptable);
				this.gc.tick();

				return;
			}
		}

		// Sidecar artwork paths can go stale (source deleted after import) — skip
		// instead of failing the job and retrying a missing source until the
		// attempts are exhausted.
		if (isAbsolute(url) && !(await this.dependencies.fileExists(url))) {
			this.logger.warn("Local artwork source is missing — skipping image sync", { url });

			return;
		}

		// Sidecar artwork arrives as local absolute paths; provider art as URLs.
		let persisted: PersistedImageInput;
		if (isAbsolute(url)) {
			persisted = await this.dependencies.prepareLocalArtwork(url, target, variant, imageType, { signal, manifestBatch: batch?.manifest });
		} else {
			persisted = await this.dependencies.downloadAndPrepare(url, target, variant, imageType, { signal, manifestBatch: batch?.manifest });
		}
		if (batch) {
			batch.replaces.push({ imageType, replace: () => replace(persisted) });
		} else {
			await replace(persisted);
			this.gc.tick();
		}
	}

	/** Writes the batch manifest once, then runs its deferred row replaces in completion order.
	 * Returns the replace failures after logging each, so a caller can still report them. */
	private async flushOwnerImageBatch(metadataId: string, batch: OwnerImageBatch): Promise<unknown[]> {
		await batch.manifest.flush();
		const failures: unknown[] = [];
		for (const pending of batch.replaces) {
			try {
				await pending.replace();
				this.gc.tick();
			} catch (error) {
				this.logger.warn("Metadata image failed — skipping it, continuing with the rest", {
					metadataId,
					imageType: pending.imageType,
					error: errorMessage(error),
				});
				failures.push(error);
			}
		}

		return failures;
	}

	private async prepareUpload(uploaded: UploadedImage, target: ImageOwnerTarget, imageType: string): Promise<PersistedOwnerImage> {
		const placed = await this.dependencies.placeAtStablePath(uploaded.localPath, {
			ownerStableKey: target.ownerStableKey,
			imageType,
			sourceHash: uploaded.sourceHash,
		});
		const persisted = { ...uploaded, ...placed };

		try {
			await this.dependencies.recordManifest(target.ownerStableKey, imageType, persisted);
		} catch (error) {
			// A reused blob belongs to another row; only this upload's own move is undone.
			if (placed.created) await this.dependencies.deleteFile(persisted.localPath);
			throw error;
		}

		return persisted;
	}
}

export const imageProcessingService = new ImageProcessingService();
