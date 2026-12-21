import type { ImageQuery } from "@reelvault/sdk/common";
import { file as bunFile } from "bun";

import { serverConfig } from "@/config/server/server.config";
import { type ImageFileRead, imageRepository } from "@/repositories/images/images.repository";
import { assertFound, DomainError } from "@/utils/errors/domain.errors";
import { boundedFileExists, deleteFile, getFileStats } from "@/utils/filesystem/file.utils";
import { resolveConfinedRealPath } from "@/utils/filesystem/path.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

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
	fileExists: confinedPathPresent,
	deleteFile: (path) => deleteFile(path),
	getOptimizedImage: (sourcePath, request, imageId, signal) =>
		imageOptimizationService.getOptimizedImage(sourcePath, request, imageId, signal),
};

/** A missing image is a plain 404 for the client, not a service failure. */
const IMAGE_MISSING_CODES = ["entity.not_found", "images.not_found"] as const;

/** Stored image paths are only ever served or removed from inside the image and cache roots. */
function imageStorageRoots(): string[] {
	return [serverConfig.paths.images, serverConfig.paths.cache];
}

/**
 * Presence probe for the confined path realpath just resolved. The bounded
 * exists() answers for regular files; a false answer falls back to one
 * bounded stat so a directory-valued row (exists: false, stat: present)
 * keeps resolving and a file deleted since realpath (both false) still
 * answers images.not_found. A degraded root raises storage.unavailable.
 */
async function confinedPathPresent(path: string): Promise<boolean> {
	if (await boundedFileExists(path)) return true;

	return (await getFileStats(path)) !== null;
}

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
				const confined = await resolveConfinedRealPath(image.localPath, imageStorageRoots());
				if (confined.status !== "confined")
					throw new DomainError("not_found", `Image file not found: ${imageId}`, { code: "images.not_found" });
				if (!(await this.dependencies.fileExists(confined.path)))
					throw new DomainError("not_found", `Image file not found: ${imageId}`, { code: "images.not_found" });

				const file = bunFile(confined.path);

				return { file, localPath: confined.path, contentType: image.contentType, width: image.width, height: image.height };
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
			const confined = await resolveConfinedRealPath(image.localPath, imageStorageRoots());
			if (confined.status === "confined") await this.dependencies.deleteFile(confined.path);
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
