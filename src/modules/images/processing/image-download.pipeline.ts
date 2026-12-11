import { copyFile, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { serverConfig } from "@/config/server/server.config";
import { getImageMetadata, type OptimizedImageResult, optimizeImageWithInfo } from "@/integrations/sharp/sharp.actions";
import type { SharpImageOptions } from "@/integrations/sharp/sharp.types";
import { createImageTemporaryPath } from "@/modules/images/image-temp-path.utils";
import { toOptimizedImageFields } from "@/modules/images/optimized-image.utils";
import type { ImageOwnerTarget, PersistedImageInput } from "@/repositories/images/images.repository";
import { recordImageManifest } from "@/services/images/image-manifest.utils";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { DomainError, errorMessage } from "@/utils/errors/domain.errors";
import { createDirectory } from "@/utils/filesystem/directory.utils";
import { createTempPath, deleteFile, downloadFile, fileExists, getFileStats, writeFileAtomic } from "@/utils/filesystem/file.utils";
import { type CatalogImageType, createImageStableKey, createImageStoragePath } from "@/utils/images/image-storage.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { getContentType } from "./content-types.utils";

interface ServiceDependencies {
	download: typeof downloadFile;
	copyLocalFile: (from: string, to: string) => Promise<void>;
	getImageMetadata: (filePath: string) => Promise<{ format: string }>;
	getFileStats: (filePath: string) => Promise<{ size: number } | null>;
	optimizeImageWithInfo: (input: string, options: SharpImageOptions, signal?: AbortSignal) => Promise<OptimizedImageResult>;
	writeFileAtomic: (path: string, content: Buffer) => Promise<void>;
	deleteFile: (path: string) => Promise<boolean>;
	fileExists: (path: string) => Promise<boolean>;
	renameFile: (from: string, to: string) => Promise<void>;
	createDirectory: (path: string) => Promise<unknown>;
	resolveVariant: (variant: CatalogImageType | "avatar") => SharpImageOptions;
	imageTmpPath: () => string;
	imagesRoot: () => string;
	recordManifest: (ownerStableKey: string, imageType: string, image: PersistedImageInput) => Promise<void>;
}

const defaultDependencies: ServiceDependencies = {
	download: (url, destination, options) => downloadFile(url, destination, options),
	copyLocalFile: (from, to) => copyFile(from, to),
	getImageMetadata: (filePath) => getImageMetadata(filePath),
	getFileStats: (filePath) => getFileStats(filePath),
	optimizeImageWithInfo: (input, options, signal) => optimizeImageWithInfo(input, options, signal),
	writeFileAtomic: (path, content) => writeFileAtomic(path, content),
	deleteFile: (path) => deleteFile(path),
	fileExists: (path) => fileExists(path),
	renameFile: (from, to) => rename(from, to),
	createDirectory: (path) => createDirectory(path),
	resolveVariant: (variant) => serverConfig.images.variants[variant],
	imageTmpPath: () => serverConfig.paths.imageTmp,
	imagesRoot: () => serverConfig.paths.images,
	recordManifest: (ownerStableKey, imageType, image) => recordImageManifest(ownerStableKey, imageType, image),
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
		signal?: AbortSignal,
	): Promise<PersistedImageInput> {
		return await this.prepareImage(target, variant, imageType, signal, (sourcePath) => this.downloadSource(url, sourcePath, signal));
	}

	/** Same optimize+persist flow as downloads, but the source is a local file (sidecar artwork). */
	async prepareLocalArtwork(
		sourceFilePath: string,
		target: ImageOwnerTarget,
		variant: CatalogImageType | "avatar",
		imageType: string,
		signal?: AbortSignal,
	): Promise<PersistedImageInput> {
		return await this.prepareImage(target, variant, imageType, signal, (sourcePath) => this.copySource(sourceFilePath, sourcePath));
	}

	async placeAtStablePath(
		localPath: string,
		source: { ownerStableKey: string; imageType: string; sourceHash: string },
	): Promise<{ localPath: string; stableKey: string }> {
		const stableKey = createImageStableKey(source);

		return { localPath: await this.moveToStablePath(localPath, stableKey, source.imageType), stableKey };
	}

	private async moveToStablePath(localPath: string, stableKey: string, imageType?: string): Promise<string> {
		const stablePath = createImageStoragePath({ root: this.dependencies.imagesRoot(), stableKey, imageType });
		if (localPath === stablePath) return stablePath;

		await this.dependencies.createDirectory(dirname(stablePath));
		if (await this.dependencies.fileExists(stablePath)) {
			await this.dependencies.deleteFile(localPath);

			return stablePath;
		}

		try {
			await this.dependencies.renameFile(localPath, stablePath);
		} catch (error) {
			throw new DomainError("internal", `Cannot move image to stable path: ${stablePath}`, { cause: error, code: "images.save_failed" });
		}

		return stablePath;
	}

	/** Temp path + optimize + stable-path placement shared by both acquisition paths. */
	private async prepareImage(
		target: ImageOwnerTarget,
		variant: CatalogImageType | "avatar",
		imageType: string,
		signal: AbortSignal | undefined,
		acquire: (sourcePath: string) => Promise<void>,
	): Promise<PersistedImageInput> {
		const temporaryPath = createImageTemporaryPath(this.dependencies.imageTmpPath());
		const source = await this.optimizeSource(temporaryPath, variant, signal, acquire);
		const placed = await this.placeAtStablePath(temporaryPath, {
			ownerStableKey: target.ownerStableKey,
			imageType,
			sourceHash: source.sourceHash,
		});

		await this.dependencies.recordManifest(target.ownerStableKey, imageType, { ...source, ...placed });

		return { ...source, ...placed };
	}

	/** Copies a local artwork file to the temp source path (kernel copy, no JS buffer). */
	private async copySource(sourceFilePath: string, sourcePath: string): Promise<void> {
		// A misnamed 20 GB file must be rejected before the kernel copies it into
		// the image temp directory.
		const stats = await this.dependencies.getFileStats(sourceFilePath);
		if (!stats) {
			throw new DomainError("not_found", `Local artwork file was not found: ${sourceFilePath}`, {
				code: "images.local_source_missing",
			});
		}

		if (stats.size > serverConfig.images.maxUploadBytes) {
			throw new DomainError("validation", `Local artwork exceeds the ${serverConfig.images.maxUploadBytes} byte limit: ${sourceFilePath}`, {
				code: "images.local_source_too_large",
				params: { maxBytes: serverConfig.images.maxUploadBytes },
			});
		}

		// awaits: sequential — the copy must exist before it is checked
		await this.dependencies.copyLocalFile(sourceFilePath, sourcePath);
		await this.assertRecognizedImage(sourcePath, `Local file has no recognized image format: ${sourceFilePath}`);
	}

	/** Downloads the URL to the temp source path, surfacing the download error in the ValidationError. */
	private async downloadSource(url: string, sourcePath: string, signal?: AbortSignal): Promise<void> {
		let downloadError: string | undefined;
		const downloaded = await this.dependencies.download(url, sourcePath, {
			signal,
			maxBytes: serverConfig.images.maxUploadBytes,
			validate: async (temporaryPath) => {
				throwIfAborted(signal);
				await this.assertRecognizedImage(temporaryPath, "Downloaded file has no recognized image format");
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
	private async assertRecognizedImage(imagePath: string, emptyFormatMessage: string): Promise<void> {
		const metadata = await this.dependencies.getImageMetadata(imagePath);
		if (metadata.format === "") throw new DomainError("validation", emptyFormatMessage, { code: "images.format_unrecognized" });

		getContentType(metadata.format);
	}

	/** Optimizes and persists the bytes `acquire` placed at the temp source path;
	 * acquisition (download vs local copy) is the only part that differs. */
	private async optimizeSource(
		localPath: string,
		variant: CatalogImageType | "avatar",
		signal: AbortSignal | undefined,
		acquire: (sourcePath: string) => Promise<void>,
	): Promise<Omit<PersistedImageInput, "localPath" | "stableKey">> {
		throwIfAborted(signal);
		await this.dependencies.createDirectory(dirname(localPath));

		const sourcePath = createTempPath(localPath, ".source.tmp");
		try {
			await acquire(sourcePath);

			throwIfAborted(signal);
			const { data, info } = await this.dependencies.optimizeImageWithInfo(sourcePath, this.dependencies.resolveVariant(variant), signal);
			try {
				await this.dependencies.writeFileAtomic(localPath, data);
			} catch (error) {
				throw new DomainError("internal", `Cannot write optimized image: ${localPath}`, { cause: error, code: "image.write_failed" });
			}

			return toOptimizedImageFields({ data, info });
		} finally {
			await this.dependencies.deleteFile(sourcePath);
		}
	}
}

export const imageDownloadPipeline = new ImageDownloadPipeline();
