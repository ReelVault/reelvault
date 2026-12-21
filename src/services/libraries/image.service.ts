import { imageProcessingService } from "@/modules/images/image-processing.service";
import { imageUploadService } from "@/modules/images/image-upload.service";
import { imageRepository } from "@/repositories/images/images.repository";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { invalidateResponseBodiesForPathPrefixes } from "@/utils/cache/response-body.cache";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import { librariesLog } from "./libraries.logger";
import { LIBRARY_WRITE_PATH_PREFIXES } from "./libraries.utils";

/** Cached library reads must see the new image after the write commits. */
function invalidateLibraryReads(): void {
	invalidateResponseBodiesForPathPrefixes(LIBRARY_WRITE_PATH_PREFIXES);
}

export async function uploadLibraryImage(libraryId: string, file: File, context?: AdminAuditContext): Promise<{ imageId: string }> {
	return await runSafely(librariesLog, "uploadLibraryImage", async () => {
		const uploaded = await imageUploadService.upload(file, { ownerType: "library", ownerId: libraryId, variant: "library" });
		const { imageId } = await imageProcessingService.replaceLibraryImageWithUpload(libraryId, uploaded);

		recordAuditSafe(
			{
				action: "update",
				resourceType: "library_image",
				resourceId: libraryId,
				after: { imageId, fileName: file.name, fileSize: file.size },
				context,
			},
			librariesLog.logger,
		);

		invalidateLibraryReads();

		return { imageId };
	});
}

export async function removeLibraryImage(libraryId: string, context?: AdminAuditContext): Promise<{ success: true }> {
	return await runSafely(librariesLog, "removeLibraryImage", async () => {
		const imageId = await imageRepository.clearLibraryImage(libraryId);

		recordAuditSafe(
			{
				action: "update",
				resourceType: "library_image",
				resourceId: libraryId,
				before: imageId ? { imageId } : undefined,
				after: { imageId: null },
				context,
			},
			librariesLog.logger,
		);

		invalidateLibraryReads();

		return { success: true as const };
	});
}
