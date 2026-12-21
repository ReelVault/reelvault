import { rename } from "node:fs/promises";
import { dirname } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { getImageMetadata, type OptimizedImageResult, optimizeImageWithInfo } from "@/integrations/sharp/sharp.actions";
import type { SharpImageOptions } from "@/integrations/sharp/sharp.types";
import { createImageTemporaryPath } from "@/modules/images/image-temp-path.utils";
import { toOptimizedImageFields } from "@/modules/images/optimized-image.utils";
import type { ImageOwnerTarget, PersistedImageInput } from "@/repositories/images/images.repository";
import { type ImageManifestBatch, recordImageManifest } from "@/services/images/image-manifest.utils";
import { resolveConfinedLibraryFilePath } from "@/services/libraries/libraries.utils";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { DomainError, errorMessage } from "@/utils/errors/domain.errors";
import { createDirectory } from "@/utils/filesystem/directory.utils";
import { createTempPath, deleteFile, downloadFile, fileExists, getFileStats, writeFileAtomic } from "@/utils/filesystem/file.utils";
import { type CatalogImageType, createImageStableKey, createImageStoragePath } from "@/utils/images/image-storage.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import { getContentType } from "./content-types.utils";

interface ServiceDependencies {
	download: typeof downloadFile;
	getImageMetadata: (filePath: string, priority?: boolean) => Promise<{ format: string }>;
	getFileStats: (filePath: string) => Promise<{ size: number; isFile: () => boolean } | null>;
	optimizeImageWithInfo: (
		input: string,
		options: SharpImageOptions,
		signal?: AbortSignal,
		priority?: boolean,
	) => Promise<OptimizedImageResult>;
	writeFileAtomic: (path: string, content: Buffer) => Promise<void>;
	deleteFile: (path: string) => Promise<boolean>;
	fileExists: (path: string) => Promise<boolean>;
	renameFile: (from: string, to: string) => Promise<void>;
	createDirectory: (path: string) => Promise<unknown>;
	resolveVariant: (variant: CatalogImageType | "avatar") => SharpImageOptions;
	imageTmpPath: () => string;
	imagesRoot: () => string;
	recordManifest: (ownerStableKey: string, imageType: string, image: PersistedImageInput) => Promise<void>;
	/** Confines a local artwork source to the active library roots before sharp opens it. */
	resolveLibraryFilePath: (filePath: string) => Promise<string | undefined>;
}

interface ImageAcquisition {
	/** Resolves the path sharp must open: the temp source for downloads, the user's own file for local artwork. */
	acquire: (sourcePath: string) => Promise<string>;
	priority?: boolean | undefined;
	/** True when the resolved path is a temp copy cleanup must delete; false for a user file read in place. */
	sourceIsTemporary: boolean;
	/** When set, the manifest entry is collected here instead of written now; the batch owner flushes it once. */
	manifestBatch?: ImageManifestBatch | undefined;
}

const defaultDependencies: ServiceDependencies = {
	download: (url, destination, options) => downloadFile(url, destination, options),
	getImageMetadata: (filePath, priority) => getImageMetadata(filePath, priority),
	getFileStats: (filePath) => getFileStats(filePath),
	optimizeImageWithInfo: (input, options, signal, priority) => optimizeImageWithInfo(input, options, signal, priority),
	writeFileAtomic: (path, content) => writeFileAtomic(path, content),
	deleteFile: (path) => deleteFile(path),
	fileExists: (path) => fileExists(path),
	renameFile: (from, to) => rename(from, to),
	createDirectory: (path) => createDirectory(path),
	resolveVariant: (variant) => serverConfig.images.variants[variant],
	imageTmpPath: () => serverConfig.paths.imageTmp,
	imagesRoot: () => serverConfig.paths.images,
	recordManifest: (ownerStableKey, imageType, image) => recordImageManifest(ownerStableKey, imageType, image),
	resolveLibraryFilePath: (filePath) => resolveConfinedLibraryFilePath(filePath),
};

export class ImageDownloadPipeline {
	readonly serviceName = "ImageDownloadPipeline";
	readonly logger = createLogger("ImageDownloadPipeline");

	private readonly dependencies: ServiceDependencies;

	constructor(dependencies: ServiceDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	async downloadAndPrepare(
		url: string,
		target: ImageOwnerTarget,
		variant: CatalogImageType | "avatar",
		imageType: string,
		options?: {
			readonly signal?: AbortSignal | undefined;
			readonly priority?: boolean | undefined;
			readonly manifestBatch?: ImageManifestBatch | undefined;
		},
	): Promise<PersistedImageInput> {
		const signal = options?.signal;
		const priority = options?.priority ?? false;

		return await this.prepareImage(target, variant, imageType, signal, {
			acquire: async (sourcePath) => {
				await this.downloadSource(url, sourcePath, signal, priority);

				return sourcePath;
			},
			priority,
			sourceIsTemporary: true,
			manifestBatch: options?.manifestBatch,
		});
	}

	/** Same optimize+persist flow as downloads, but the source is a local file (sidecar artwork). */
	async prepareLocalArtwork(
		sourceFilePath: string,
		target: ImageOwnerTarget,
		variant: CatalogImageType | "avatar",
		imageType: string,
		options?: { readonly signal?: AbortSignal | undefined; readonly manifestBatch?: ImageManifestBatch | undefined },
	): Promise<PersistedImageInput> {
		return await this.prepareImage(target, variant, imageType, options?.signal, {
			acquire: async () => {
				const confinedPath = await this.dependencies.resolveLibraryFilePath(sourceFilePath);
				if (!confinedPath) {
					throw new DomainError("not_found", `Local artwork source is outside the configured libraries: ${sourceFilePath}`, {
						code: "images.local_source_missing",
					});
				}
				await this.assertLocalSource(confinedPath);

				return confinedPath;
			},
			sourceIsTemporary: false,
			manifestBatch: options?.manifestBatch,
		});
	}

	/**
	 * Places the optimized bytes at the stable path. `created` is true only when
	 * this call moved a file into place: a blob that was already there may be
	 * served by another row, so a failed upload must leave it alone.
	 */
	async placeAtStablePath(
		localPath: string,
		source: { ownerStableKey: string; imageType: string; sourceHash: string },
	): Promise<{ localPath: string; stableKey: string; created: boolean }> {
		const stableKey = createImageStableKey(source);
		const placed = await this.moveToStablePath(localPath, stableKey, source.imageType);

		return { ...placed, stableKey };
	}

	private async moveToStablePath(
		localPath: string,
		stableKey: string,
		imageType?: string,
	): Promise<{ localPath: string; created: boolean }> {
		const stablePath = createImageStoragePath({ root: this.dependencies.imagesRoot(), stableKey, imageType });
		if (localPath === stablePath) return { localPath: stablePath, created: false };

		const [stableExists] = await Promise.all([
			this.dependencies.fileExists(stablePath),
			this.dependencies.createDirectory(dirname(stablePath)),
		]);
		if (stableExists) {
			await this.dependencies.deleteFile(localPath);

			return { localPath: stablePath, created: false };
		}

		try {
			await this.dependencies.renameFile(localPath, stablePath);
		} catch (error) {
			throw new DomainError("internal", `Cannot move image to stable path: ${stablePath}`, { cause: error, code: "images.save_failed" });
		}

		return { localPath: stablePath, created: true };
	}

	/** Temp path + optimize + stable-path placement shared by both acquisition paths. */
	private async prepareImage(
		target: ImageOwnerTarget,
		variant: CatalogImageType | "avatar",
		imageType: string,
		signal: AbortSignal | undefined,
		acquisition: ImageAcquisition,
	): Promise<PersistedImageInput> {
		const temporaryPath = createImageTemporaryPath(this.dependencies.imageTmpPath());
		const source = await this.optimizeSource(temporaryPath, variant, signal, acquisition);
		const placed = await this.placeAtStablePath(temporaryPath, {
			ownerStableKey: target.ownerStableKey,
			imageType,
			sourceHash: source.sourceHash,
		});

		// The placement flag belongs to the caller that may clean up a failed upload, not to the stored image.
		const persisted = { ...source, localPath: placed.localPath, stableKey: placed.stableKey };
		if (acquisition.manifestBatch) {
			acquisition.manifestBatch.record(target.ownerStableKey, imageType, persisted);
		} else {
			await this.dependencies.recordManifest(target.ownerStableKey, imageType, persisted);
		}

		return persisted;
	}

	/** Validates a local artwork file in place; sharp then opens this path directly, with no temp copy. */
	private async assertLocalSource(sourceFilePath: string): Promise<void> {
		// A misnamed 20 GB file must be rejected before sharp opens it.
		const stats = await this.dependencies.getFileStats(sourceFilePath);
		if (!stats) {
			throw new DomainError("not_found", `Local artwork file was not found: ${sourceFilePath}`, {
				code: "images.local_source_missing",
			});
		}
		// A FIFO blocks sharp's open until a writer appears and a device such as
		// /dev/zero never ends; only a regular file is an artwork source.
		if (!stats.isFile()) {
			throw new DomainError("validation", `Local artwork source is not a regular file: ${sourceFilePath}`, {
				code: "images.local_source_missing",
			});
		}

		if (stats.size > serverConfig.images.maxUploadBytes) {
			throw new DomainError("validation", `Local artwork exceeds the ${serverConfig.images.maxUploadBytes} byte limit: ${sourceFilePath}`, {
				code: "images.local_source_too_large",
				params: { maxBytes: serverConfig.images.maxUploadBytes },
			});
		}

		await this.assertRecognizedImage(sourceFilePath, `Local file has no recognized image format: ${sourceFilePath}`);
	}

	/** Downloads the URL to the temp source path, surfacing the download error in the ValidationError. */
	private async downloadSource(url: string, sourcePath: string, signal: AbortSignal | undefined, priority = false): Promise<void> {
		let downloadError: string | undefined;
		const downloaded = await this.dependencies.download(url, sourcePath, {
			signal,
			maxBytes: serverConfig.images.maxUploadBytes,
			validate: async (temporaryPath) => {
				throwIfAborted(signal);
				await this.assertRecognizedImage(temporaryPath, "Downloaded file has no recognized image format", priority);
			},
			onError: (error) => {
				downloadError = errorMessage(error);
			},
		});
		if (!downloaded)
			throw new DomainError("validation", `Cannot download a valid image from ${url}${downloadError ? `: ${downloadError}` : ""}`, {
				code: "images.download_failed",
			});
	}

	/** Rejects an empty detected format, then checks the format against the content-type allowlist. */
	private async assertRecognizedImage(imagePath: string, emptyFormatMessage: string, priority = false): Promise<void> {
		const metadata = await this.dependencies.getImageMetadata(imagePath, priority);
		if (metadata.format === "") throw new DomainError("validation", emptyFormatMessage, { code: "images.format_unrecognized" });

		getContentType(metadata.format);
	}

	/** Optimizes the path `acquire` resolves and persists the result at `localPath`;
	 * acquisition (downloaded temp copy vs local file read in place) is the only part that differs. */
	private async optimizeSource(
		localPath: string,
		variant: CatalogImageType | "avatar",
		signal: AbortSignal | undefined,
		acquisition: ImageAcquisition,
	): Promise<Omit<PersistedImageInput, "localPath" | "stableKey">> {
		throwIfAborted(signal);
		await this.dependencies.createDirectory(dirname(localPath));

		const sourcePath = createTempPath(localPath, ".source.tmp");
		try {
			const inputPath = await acquisition.acquire(sourcePath);

			throwIfAborted(signal);
			const { data, info } = await this.dependencies.optimizeImageWithInfo(
				inputPath,
				this.dependencies.resolveVariant(variant),
				signal,
				acquisition.priority ?? false,
			);
			try {
				await this.dependencies.writeFileAtomic(localPath, data);
			} catch (error) {
				throw new DomainError("internal", `Cannot write optimized image: ${localPath}`, { cause: error, code: "image.write_failed" });
			}

			return toOptimizedImageFields({ data, info });
		} finally {
			if (acquisition.sourceIsTemporary) await this.dependencies.deleteFile(sourcePath);
		}
	}
}

export const imageDownloadPipeline = new ImageDownloadPipeline();
