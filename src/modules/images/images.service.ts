import type { ImageQuery } from "@reelvault/sdk/common";
import { file as bunFile } from "bun";
import { serverConfig } from "@/config/server/server.config";
import { type ImageFileRead, imageRepository } from "@/repositories/images.repository";
import { assertFound, DomainError } from "@/utils/domain.errors";
import { deleteFile, fileExists } from "@/utils/file.utils";
import { createLogger } from "@/utils/logger.utils";
import { runSafely } from "@/utils/safe-execute.utils";
import { parseImageRequest } from "./cache/image-request.parser";
import { imageOptimizationService, type OptimizedImage } from "./image-optimization.service";
import { invalidateImageVariants } from "./image-variant.cache";

interface ServiceDependencies {
	findForFileRead: (imageId: string) => Promise<ImageFileRead | undefined>;
	deleteAndReturn: (imageId: string) => Promise<{ localPath: string } | undefined>;
	fileExists: (path: string) => Promise<boolean>;
	deleteFile: (path: string) => Promise<boolean>;
	getOptimizedImage: (sourcePath: string, request: ImageQuery, imageId?: string, signal?: AbortSignal) => Promise<OptimizedImage>;
}

const defaultDependencies: ServiceDependencies = {
	findForFileRead: (imageId) => imageRepository.findForFileRead(imageId),
	deleteAndReturn: (imageId) => imageRepository.deleteAndReturn(imageId),
	fileExists: (path) => fileExists(path),
	deleteFile: (path) => deleteFile(path),
	getOptimizedImage: (sourcePath, request, imageId, signal) =>
		imageOptimizationService.getOptimizedImage(sourcePath, request, imageId, signal),
};

/** A missing image is a plain 404 for the client, not a service failure. */
const IMAGE_MISSING_CODES = ["entity.not_found", "images.not_found"] as const;

export class ImagesService {
	readonly serviceName = "ImagesService";
	readonly logger = createLogger("ImagesService");

	private readonly dependencies: ServiceDependencies;

	constructor(dependencies: ServiceDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	async getById(
		imageId: string,
	): Promise<{ file: ReturnType<typeof bunFile>; localPath: string; contentType: string; width: number | null; height: number | null }> {
		return await runSafely(
			this,
			"getById",
			async () => {
				const image = await this.dependencies.findForFileRead(imageId);
				assertFound(image, "Image", imageId);
				const file = bunFile(image.localPath);
				if (!(await this.dependencies.fileExists(image.localPath)))
					throw new DomainError("not_found", `Image file not found: ${imageId}`, { code: "images.not_found" });

				return { file, localPath: image.localPath, contentType: image.contentType, width: image.width, height: image.height };
			},
			{ expectedErrorCodes: IMAGE_MISSING_CODES },
		);
	}

	async getOptimizedById(imageId: string, request: ImageQuery, signal?: AbortSignal) {
		return await runSafely(
			this,
			"getOptimizedById",
			async () => {
				const image = await this.getById(imageId);
				const noQuery = request.width === undefined && request.height === undefined && request.quality === undefined;
				if (noQuery || isUnchangedWebpWidth(image, request)) {
					return { file: image.file, contentType: image.contentType, options: null };
				}

				const optimized = await this.dependencies.getOptimizedImage(image.localPath, request, imageId, signal);

				return {
					file: optimized.file,
					contentType: optimized.contentType,
					options: optimized.options,
					etag: optimized.etag,
					lastModifiedMs: optimized.lastModifiedMs,
				};
			},
			{ expectedErrorCodes: IMAGE_MISSING_CODES },
		);
	}

	async delete(imageId: string): Promise<{ success: boolean }> {
		return await runSafely(this, "delete", async () => {
			const image = await this.dependencies.deleteAndReturn(imageId);

			assertFound(image, "Image", imageId);
			await this.dependencies.deleteFile(image.localPath);
			invalidateImageVariants(imageId);

			return { success: true };
		});
	}
}

/**
 * A WebP source requested at or above its own width leaves the pixels untouched:
 * `withoutEnlargement` keeps the source size and a width-only request keeps the aspect ratio.
 * The original bytes are already WebP, so re-encoding would only burn CPU and add a cache variant.
 */
function isUnchangedWebpWidth(image: { contentType: string; width: number | null }, request: ImageQuery): boolean {
	if (request.width === undefined || request.height !== undefined || request.quality !== undefined) return false;
	if (image.contentType !== "image/webp" || image.width === null) return false;

	return parseImageRequest(request, serverConfig.images).width >= image.width;
}

export const imagesService = new ImagesService();
