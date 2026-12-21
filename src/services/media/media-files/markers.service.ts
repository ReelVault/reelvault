import type { CreateMediaMarker, MediaMarker, MediaMarkerFilters } from "@reelvault/sdk/common";

import { toPublicMarker } from "@/integrations/drizzle-orm/utils/media-marker.mapper";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { mediaMarkersRepository } from "@/repositories/media/media-markers.repository";
import { unitOfWorkRepository } from "@/repositories/shared/unit-of-work.repository";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import {
	groupMarkersByMediaFile,
	MARKER_TRANSFER_MAX_LINES,
	parseMarkersNdjson,
	serializeMarkersNdjson,
} from "@/services/media/media-files/marker-transfer.utils";
import { assertExists, DomainError } from "@/utils/errors/domain.errors";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import { mediaFilesLog } from "./media-files.logger";
import { assertMediaFileExists } from "./queries.reader";

/** Every marker matching the filters as NDJSON; an export past the cap is refused rather than cut short. */
export async function exportMarkers(query: MediaMarkerFilters): Promise<string> {
	return await runSafely(mediaFilesLog, "exportMarkers", async () => {
		const markers = await mediaMarkersRepository.findAll({ ...query, limit: MARKER_TRANSFER_MAX_LINES + 1 });
		if (markers.length > MARKER_TRANSFER_MAX_LINES) {
			throw new DomainError("validation", `The marker export holds at most ${MARKER_TRANSFER_MAX_LINES} markers; narrow the filters`, {
				code: "media.markers_export_too_large",
				params: { limit: MARKER_TRANSFER_MAX_LINES },
			});
		}

		return await serializeMarkersNdjson(markers.map((item) => toPublicMarker(item)));
	});
}

/**
 * Replaces the markers of every media file the NDJSON names in one pass. Every file and every range is
 * checked before the first marker is written, so an unknown file or an invalid range refuses the whole
 * import (the old per-file loop could stop halfway).
 */
export async function importMarkers(text: string, context?: AdminAuditContext): Promise<{ mediaFiles: number; markers: number }> {
	return await runSafely(mediaFilesLog, "importMarkers", async () => {
		const grouped = groupMarkersByMediaFile(await parseMarkersNdjson(text));
		const mediaFileIds = [...grouped.keys()];

		const snapshots = await unitOfWorkRepository.run(
			async (tx) => {
				const existing = await mediaRepository.findExistingIds(mediaFileIds, tx);
				const missing = mediaFileIds.find((mediaFileId) => !existing.has(mediaFileId));
				if (missing !== undefined) {
					throw new DomainError("validation", `The marker import names an unknown media file: ${missing}`, {
						code: "media.markers_import_unknown_file",
						params: { mediaFileId: missing },
					});
				}

				return await mediaMarkersRepository.replaceMarkersForMediaFiles(grouped, undefined, tx);
			},
			{ immediate: true },
		);
		let markers = 0;
		for (const [mediaFileId, items] of grouped) {
			markers += items.length;
			const snapshot = snapshots.get(mediaFileId);
			recordAuditSafe(
				{
					action: "update",
					resourceType: "media_markers",
					resourceId: mediaFileId,
					before: (snapshot?.before ?? []).map((item) => toPublicMarker(item)),
					after: (snapshot?.after ?? []).map((item) => toPublicMarker(item)),
					context,
				},
				mediaFilesLog.logger,
			);
		}

		return { mediaFiles: grouped.size, markers };
	});
}

export async function setMarkers(
	mediaFileId: string,
	markers: readonly CreateMediaMarker[],
	context?: AdminAuditContext,
): Promise<MediaMarker[]> {
	return await runSafely(mediaFilesLog, "setMarkers", async () => {
		// Server-owned semantic validation (moved out of the SDK client).
		const invalid = markers.find((marker) => marker.endSeconds < marker.startSeconds);
		if (invalid)
			throw new DomainError("validation", `Marker end must not precede its start (${invalid.type})`, {
				code: "media_file.marker_range_invalid",
			});

		const { before, saved } = await unitOfWorkRepository.run(
			async (tx) => {
				const mediaFileExists = await mediaRepository.isExists({ primaryId: mediaFileId, tx });
				assertExists(mediaFileExists, "MediaFile", mediaFileId);
				const previous = await mediaMarkersRepository.findByMediaFileId(mediaFileId, tx);
				const replaced = await mediaMarkersRepository.replaceMarkersForMediaFile(mediaFileId, markers, undefined, tx);

				return { before: previous, saved: replaced };
			},
			{ immediate: true },
		);
		const after = saved.map((item) => toPublicMarker(item));

		recordAuditSafe(
			{
				action: "update",
				resourceType: "media_markers",
				resourceId: mediaFileId,
				before: before.map((item) => toPublicMarker(item)),
				after,
				context,
			},
			mediaFilesLog.logger,
		);

		return after;
	});
}

export async function deleteMarkers(mediaFileId: string, context?: AdminAuditContext): Promise<{ success: boolean }> {
	return await runSafely(mediaFilesLog, "deleteMarkers", async () => {
		// awaits: sequential — the file is checked and its markers read before they are deleted
		await assertMediaFileExists(mediaFileId);
		const before = await mediaMarkersRepository.findByMediaFileId(mediaFileId);
		await mediaMarkersRepository.deleteByMediaFileId(mediaFileId);

		recordAuditSafe(
			{
				action: "delete",
				resourceType: "media_markers",
				resourceId: mediaFileId,
				before: before.map((item) => toPublicMarker(item)),
				context,
			},
			mediaFilesLog.logger,
		);

		return { success: true };
	});
}
