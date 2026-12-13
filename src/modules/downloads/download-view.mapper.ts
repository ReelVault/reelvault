import type { Permission, ResourceActions } from "@reelvault/sdk/common";
import type { DownloadStatus } from "@/integrations/drizzle-orm/constants/downloads.constants";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import type { DownloadProfilePageRow, DownloadRow } from "@/repositories/downloads/downloads.repository";
import { downloadActions } from "@/services/auth/permissions/admin-actions.service";
import { toErrorCode } from "@/utils/errors/domain.errors";

/** Display facts the server resolves for the downloads page; the client never joins catalog rows itself. */
export interface DownloadDisplayFields {
	type: "movie" | "series";
	mediaType: "movie" | "tv_show" | null;
	title: string;
	seasonNumber: number | null;
	episodeNumber: number | null;
	episodeTitle: string | null;
}

/** A job with the page's display facts resolved; single-job routes keep the SDK DTO without them. */
export type DownloadListView = DownloadJobView & DownloadDisplayFields;

/** The joined title/episode columns become the display fields of a downloads-page item. */
export function displayOf(row: DownloadProfilePageRow): DownloadDisplayFields {
	return {
		type: row.mediaType === "tv_show" ? "series" : "movie",
		mediaType: row.mediaType,
		title: row.title ?? row.fileName ?? row.id,
		seasonNumber: row.seasonNumber,
		episodeNumber: row.episodeNumber,
		episodeTitle: row.episodeTitle,
	};
}

export interface DownloadJobView {
	id: string;
	mediaFileId: string;
	/** Title the media file belongs to; null when it no longer has one. */
	metadataId: string | null;
	quality: string;
	status: DownloadStatus;
	progressPercent: number;
	sizeBytes: number | null;
	fileName: string | null;
	downloadUrl: string | null;
	errorCode: string | null;
	/** Pinned downloads are kept out of the watched-retention sweep. */
	pinned: boolean;
	createdAt: string;
	updatedAt: string;
	actions?: ResourceActions;
}

export function toDownloadView(
	row: DownloadRow,
	metadataId: string | null,
	permissions?: readonly Permission[],
	pinned = false,
): DownloadJobView {
	const view: DownloadJobView = {
		id: row.id,
		mediaFileId: row.mediaFileId,
		metadataId,
		quality: row.quality,
		status: row.status,
		progressPercent: row.progressPercent,
		// While a download waits or runs, sizeBytes holds its quota reservation
		// (the source size); only a completed row reports an artifact size.
		sizeBytes: row.status === "completed" ? row.sizeBytes : null,
		fileName: row.fileName,
		downloadUrl: row.status === "completed" ? `/v1/me/downloads/${row.id}/file` : null,
		errorCode: toErrorCode(row.errorText, "download.failed"),
		pinned,
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
	};
	if (!permissions) return view;

	return { ...view, actions: downloadActions({ permissions, status: view.status }) };
}

/** Projects one job view to the requested `fields`; without them the view is returned unchanged. */
export function projectDownloadView(view: DownloadJobView, fields?: string): DownloadJobView {
	return applyFields(view, parseFields({ fields }));
}
