import { dirname } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { optimizeImageWithInfo } from "@/integrations/sharp/sharp.actions";
import { detectImageFormat } from "@/modules/images/image-format.utils";
import { createImageTemporaryPath } from "@/modules/images/image-temp-path.utils";
import { MIB } from "@/utils/bytes/bytes.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createDirectory } from "@/utils/filesystem/directory.utils";
import { writeFileAtomic } from "@/utils/filesystem/file.utils";
import type { CatalogImageType } from "@/utils/images/image-storage.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import { type OptimizedImageFields, toOptimizedImageFields } from "./optimized-image.utils";

type ImageUploadTarget =
	| { ownerType: "metadata"; ownerId: string; variant: CatalogImageType }
	| { ownerType: "profile"; ownerId: string; variant: "avatar" }
	| { ownerType: "library"; ownerId: string; variant: "library" };

export interface UploadedImage extends OptimizedImageFields {
	localPath: string;
}

class ImageUploadService {
	readonly serviceName = "ImageUploadService";
	readonly logger = createLogger("ImageUploadService");

	async upload(file: File, target: ImageUploadTarget): Promise<UploadedImage> {
		if (file.size > serverConfig.images.maxUploadBytes) {
			throw new DomainError("validation", `Image upload exceeds the ${serverConfig.images.maxUploadBytes / MIB} MB limit`, {
				code: "images.upload_too_large",
				params: { maxBytes: serverConfig.images.maxUploadBytes, size: file.size },
			});
		}

		// The declared MIME type is client-controlled — the payload itself must
		// carry a known raster-image signature (SVG markup is rejected here).
		const source = Buffer.from(await file.arrayBuffer());
		if (!detectImageFormat(source))
			throw new DomainError("validation", "Uploaded file is not a supported raster image", { code: "images.unsupported_format" });

		// The bytes carry a raster signature but may still be damaged or past the
		// decode ceiling: that is the sender's file, not a server failure.
		const { data, info } = await optimizeImageWithInfo(source, serverConfig.images.variants[target.variant], undefined, true).catch(
			(error: unknown) => {
				throw new DomainError("validation", "Uploaded image cannot be decoded", { cause: error, code: "images.unreadable" });
			},
		);
		if (!(info.width && info.height)) {
			throw new DomainError("internal", "Optimized image is invalid", { code: "images.optimized_invalid" });
		}

		const localPath = createImageTemporaryPath(serverConfig.paths.imageTmp);
		await createDirectory(dirname(localPath));
		try {
			await writeFileAtomic(localPath, data);
		} catch (error) {
			throw new DomainError("internal", "Cannot write optimized image", { cause: error, code: "image.write_failed" });
		}

		return { localPath, ...toOptimizedImageFields({ data, info }) };
	}
}

export const imageUploadService = new ImageUploadService();
