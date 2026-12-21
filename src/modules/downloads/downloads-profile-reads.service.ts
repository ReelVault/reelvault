import type { Permission } from "@reelvault/sdk/common";

import type { DownloadStatus } from "@/integrations/drizzle-orm/constants/downloads.constants";
import { createPageResponse, resolvePageParams } from "@/integrations/drizzle-orm/query/pagination.utils";
import { applyFields, includesField, type ParsedFieldsConfig, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { downloadsRepository } from "@/repositories/downloads/downloads.repository";
import { contentRatingPolicyForProfile } from "@/services/users/ratings/content-rating.service";

import { displayOf, type DownloadDisplayFields, type DownloadJobView, toDownloadView } from "./download-view.mapper";
import { getStorageQuota, type StorageQuota } from "./download.runner";

/** A profile's download page is bounded independently of the system-wide pagination default. */
const DOWNLOADS_PAGE_DEFAULT_LIMIT = 20;
const DOWNLOADS_PAGE_MAX_LIMIT = 100;

export interface DownloadsListQuery {
	page?: number | undefined;
	limit?: number | undefined;
	fields?: string | undefined;
	status?: DownloadStatus | undefined;
	type?: "movie" | "series" | undefined;
	sortBy?: "createdAt" | "title" | "size" | "status" | "fileName" | undefined;
	sortOrder?: "asc" | "desc" | undefined;
	q?: string | undefined;
}

export interface DownloadsListPage {
	/** Display fields are present only when the gated read loaded them (see `listDownloadsForProfile`). */
	data: Array<DownloadJobView & Partial<DownloadDisplayFields>>;
	quota: StorageQuota;
	page: number;
	limit: number;
	total: number;
	totalPages: number;
	hasMore: boolean;
}

/** The display fields of a job row; naming any of them in `fields` keeps the display read on the gated path. */
const DISPLAY_FIELD_NAMES = ["pinned", "type", "mediaType", "title", "seasonNumber", "episodeNumber", "episodeTitle"] as const;
/** The title fields of the detail read (the pin is answered there regardless of `include`). */
const DETAIL_DISPLAY_FIELD_NAMES = ["type", "mediaType", "title", "seasonNumber", "episodeNumber", "episodeTitle"] as const;

/** True when an explicit `fields` projection names one of `names`. */
function fieldsNameAny(fields: ParsedFieldsConfig, names: readonly string[]): boolean {
	if (fields.fields.length === 0) return false;

	return names.some((name) => includesField(fields, name));
}

/**
 * One filtered, sorted page of the profile's downloads plus the shared page envelope and its storage quota.
 * The route passes the `include` set it parsed: the display joins and the pin lookup run only when
 * `include=display` was asked for or `fields` names a display field — otherwise the route prunes
 * both. Internal callers pass no set and keep the full display read.
 */
export async function listDownloadsForProfile(
	profileId: string,
	query: DownloadsListQuery = {},
	permissions?: readonly Permission[],
	included?: ReadonlySet<string>,
): Promise<DownloadsListPage> {
	const pagination = resolvePageParams(query, { defaultLimit: DOWNLOADS_PAGE_DEFAULT_LIMIT, maxLimit: DOWNLOADS_PAGE_MAX_LIMIT });
	const fields = parseFields({ fields: query.fields });
	const loadDisplay = included === undefined || included.has("display") || fieldsNameAny(fields, DISPLAY_FIELD_NAMES);
	// The profile's rating ceiling filters in SQL (page and count alike); an unrestricted profile
	// resolves to no filter, so its read keeps today's statements byte-for-byte.
	const contentRatingPolicy = await contentRatingPolicyForProfile(profileId);
	const [result, quota] = await Promise.all([
		downloadsRepository.findProfilePage({
			...query,
			profileId,
			limit: pagination.limit,
			offset: pagination.offset,
			includeDisplay: loadDisplay,
			...(contentRatingPolicy ? { contentRatingPolicy } : {}),
		}),
		getStorageQuota(profileId),
	]);
	let pinnedIds = new Set<string>();
	if (loadDisplay) pinnedIds = await downloadsRepository.findPinnedIds(result.data.map((row) => row.id));
	const meta = createPageResponse({ total: result.total, pagination });

	return {
		...meta,
		data: result.data.map((row) =>
			applyFields(
				{
					...toDownloadView(row, row.metadataId, permissions, pinnedIds.has(row.id)),
					...(loadDisplay ? displayOf(row) : {}),
				},
				fields,
			),
		),
		quota,
	};
}

/**
 * One owned job with its pin and title fields; the route prunes the title fields unless
 * `include=display` asks. The route passes its include set and `fields`: the display joins run
 * only when `include=display` was asked for or `fields` names a title field, and the pin lookup
 * only when the projection keeps the pin (the pin is answered regardless of `include`).
 * Internal callers pass no options and keep the full read.
 */
export async function getProfileJobView(
	jobId: string,
	profileId: string,
	permissions?: readonly Permission[],
	options?: { included?: ReadonlySet<string> | undefined; fields?: string | undefined },
): Promise<(DownloadJobView & Partial<DownloadDisplayFields>) | null> {
	const included = options?.included;
	const fields = parseFields({ fields: options?.fields });
	const loadDisplay = included === undefined || included.has("display") || fieldsNameAny(fields, DETAIL_DISPLAY_FIELD_NAMES);
	const loadPinned = included === undefined || fields.fields.length === 0 || includesField(fields, "pinned");
	// Same ceiling as the list: a job above it reads as absent, exactly like a missing or foreign id.
	const contentRatingPolicy = await contentRatingPolicyForProfile(profileId);
	const [row] = (
		await downloadsRepository.findProfilePage({
			profileId,
			id: jobId,
			limit: 1,
			offset: 0,
			includeDisplay: loadDisplay,
			...(contentRatingPolicy ? { contentRatingPolicy } : {}),
		})
	).data;
	if (!row) return null;
	let pinned = false;
	if (loadPinned) pinned = await downloadsRepository.isPinned(row.id);

	return { ...toDownloadView(row, row.metadataId, permissions, pinned), ...(loadDisplay ? displayOf(row) : {}) };
}
