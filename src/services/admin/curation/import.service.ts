import { parseFileName } from "@/modules/recognition/utils/recognition.utils";
import { scanFindingsRepository } from "@/repositories/libraries/scan-findings.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { getLibraryForScan } from "@/services/libraries/crud.service";
import { assertFound, DomainError } from "@/utils/errors/domain.errors";
import { mapLibraryType } from "@/utils/media/media-metadata.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import type { MediaFileIngestTaskDependencies } from "@/workers/definitions/media/media-file-ingest/media-file-ingest.types";

import { assertMetadataForLibrary, createMinimalMetadata, curatedIngest, getCuratedMetadata } from "./curated-match.service";
import { curatorLog } from "./curator.logger";

export interface ManualImportInput {
	libraryId: string;
	filePath: string;
	metadataId?: string | undefined;
	title?: string | undefined;
	context?: AdminAuditContext | undefined;
	/** Test seam for side effects that leave the process (worker queues, sidecars, plugin events). */
	dependencies?: Partial<MediaFileIngestTaskDependencies> | undefined;
}

/**
 * DEC-01: creates a playable record from an unmatched file but leaves the
 * finding in place until a curator actually matches it. Existing media files
 * at the same path are refused instead of creating a second record.
 */
export async function importFinding(
	input: ManualImportInput,
): Promise<{ metadataId: string; mediaFileId: string | null; created: boolean }> {
	return await runSafely(curatorLog, "importFinding", async () => {
		const [library, finding] = await Promise.all([
			getLibraryForScan(input.libraryId, { fields: "id,type" }),
			scanFindingsRepository.findByPath(input.libraryId, input.filePath),
		]);
		assertFound(
			finding,
			"Scan finding",
			input.filePath,
			() =>
				new DomainError("not_found", `Scan finding not found: ${input.filePath}`, {
					code: "admin.curation.finding_not_found",
					params: { filePath: input.filePath },
				}),
		);

		const existing = await mediaRepository.findIdByFilePath(input.filePath);
		if (existing) {
			throw new DomainError("conflict", "A media file already exists at this path", {
				code: "admin.curation.duplicate_path",
				params: { filePath: input.filePath },
			});
		}

		const libraryType = mapLibraryType(library.type);
		let metadataId = input.metadataId;
		if (metadataId === undefined) {
			let title = input.title?.trim();
			title ??= parseFileName(finding.fileName)?.title;
			title ??= finding.fileName;
			metadataId = (await createMinimalMetadata(libraryType, title, input.context)).id;
		} else {
			const metadata = await getCuratedMetadata(metadataId);
			assertMetadataForLibrary(metadata, libraryType);
		}

		const imported = await curatedIngest({
			libraryId: input.libraryId,
			filePath: input.filePath,
			metadataId,
			keepFinding: true,
			context: input.context,
			dependencies: input.dependencies,
		});

		recordAuditSafe(
			{
				action: "create",
				resourceType: "media_file",
				resourceId: imported.mediaFileId ?? input.filePath,
				after: { libraryId: input.libraryId, filePath: input.filePath, metadataId, findingKept: true },
				context: input.context,
			},
			curatorLog.logger,
		);

		return { metadataId, mediaFileId: imported.mediaFileId, created: imported.created };
	});
}
