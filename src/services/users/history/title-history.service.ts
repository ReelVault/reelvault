import type { AddTitleHistoryEntry, TitleHistoryQuery, TitleHistoryResponse } from "@reelvault/sdk/common";
import { createPageResponse, resolvePageParams } from "@/integrations/drizzle-orm/query/pagination.utils";
import { unitOfWorkRepository } from "@/repositories/shared/unit-of-work.repository";
import { findTitleHistoryPage, type TitleHistoryEntry } from "@/repositories/users/watched-history/history-export.reader";
import { findMediaFileForTitle, findViewingForTitle, titleExists } from "@/repositories/users/watched-history/title-history.reader";
import { watchedHistoryRepository } from "@/repositories/users/watched-history/watched-history.repository";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { invalidateProfileCaches } from "@/services/users/profiles/cache-invalidation.cache";
import { assertTitleAllowedForProfile } from "@/services/users/ratings/content-rating.service";
import { allowedMetadataIdsForProfile } from "@/services/users/ratings/profile-rating.service";
import { assertProfileId, DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely, type SafeExecuteContext } from "@/utils/safe-execute/safe-execute.utils";
import { parseDateRangeBound } from "@/utils/time/time.utils";

/** SDK optional fields do not include `undefined`; callers pass parsed values that may be absent. */
type LooseOptional<T> = { [K in keyof T]?: T[K] | undefined };

/** The SDK response with the repository's required entry fields the API response pins. */
type TitleHistoryResult = Omit<TitleHistoryResponse, "data"> & { data: TitleHistoryEntry[] };

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
/** A client and the server may disagree by a moment; a later date is still refused. */
const FUTURE_SKEW_MS = 60_000;

function titleNotFound(metadataId: string): DomainError {
	return new DomainError("not_found", "Metadata not found", {
		code: "entity.not_found",
		params: { entityType: "Metadata", entityId: metadataId },
	});
}

function entryNotFound(historyId: string): DomainError {
	return new DomainError("not_found", "Viewing not found", {
		code: "history.entry.not_found",
		params: { historyId },
	});
}

/** A query bound expands a date-only value to the whole UTC day. */
function parseDate(value: string | undefined, code: string, bound?: "from" | "to"): Date | undefined {
	if (value === undefined) return undefined;
	const date = bound ? parseDateRangeBound(value, bound) : new Date(value);
	if (Number.isNaN(date.getTime())) throw new DomainError("validation", "Invalid date", { code });

	return date;
}

function watchedDate(value: string | undefined): Date {
	const date = parseDate(value, "history.entry.invalid_date") ?? new Date();
	if (date.getTime() > Date.now() + FUTURE_SKEW_MS) {
		throw new DomainError("validation", "Viewing date is in the future", { code: "history.entry.future_date" });
	}

	return date;
}

interface TitleHistoryService extends SafeExecuteContext {
	getHistory(metadataId: string, profileId: string | undefined, query: LooseOptional<TitleHistoryQuery>): Promise<TitleHistoryResult>;
	addViewing(
		metadataId: string,
		body: LooseOptional<AddTitleHistoryEntry>,
		profileId: string | undefined,
		context?: AdminAuditContext,
	): Promise<{ success: true }>;
	removeViewing(
		metadataId: string,
		historyId: string,
		profileId: string | undefined,
		context?: AdminAuditContext,
	): Promise<{ success: true }>;
	clearViewings(metadataId: string, profileId: string | undefined, context?: AdminAuditContext): Promise<{ removed: number }>;
}

export const titleHistoryService: TitleHistoryService = {
	serviceName: "TitleHistoryService",
	logger: createLogger("TitleHistoryService"),

	async getHistory(
		metadataId: string,
		profileId: string | undefined,
		query: LooseOptional<TitleHistoryQuery>,
	): Promise<TitleHistoryResult> {
		return await runSafely(titleHistoryService, "getHistory", async () => {
			assertProfileId(profileId);
			if (!(await titleExists(metadataId))) throw titleNotFound(metadataId);
			if (!(await allowedMetadataIdsForProfile(profileId, [metadataId])).has(metadataId)) throw titleNotFound(metadataId);

			const from = parseDate(query.from, "history.title.invalid_date", "from");
			const to = parseDate(query.to, "history.title.invalid_date", "to");
			if (from && to && from > to) {
				throw new DomainError("validation", "Invalid history date range", { code: "history.title.invalid_date_range" });
			}

			const pagination = resolvePageParams(query, { defaultLimit: DEFAULT_LIMIT, maxLimit: MAX_LIMIT });
			const page = await findTitleHistoryPage({
				profileId,
				metadataId,
				from,
				to,
				limit: pagination.limit,
				offset: pagination.offset,
				includeEpisodes: query.includeEpisodes ?? false,
			});

			return {
				...createPageResponse({ total: page.total, pagination, data: page.data }),
				playCount: page.total,
				firstPlayedAt: page.firstPlayedAt,
				lastPlayedAt: page.lastPlayedAt,
			};
		});
	},

	async addViewing(
		metadataId: string,
		body: LooseOptional<AddTitleHistoryEntry>,
		profileId: string | undefined,
		context?: AdminAuditContext,
	): Promise<{ success: true }> {
		return await runSafely(titleHistoryService, "addViewing", async () => {
			assertProfileId(profileId);
			if (!(await titleExists(metadataId))) throw titleNotFound(metadataId);
			// A manual viewing is a write the filtered history would hide, so it is
			// refused with the same 404 the read answers, before any row is written.
			await assertTitleAllowedForProfile(profileId, metadataId);

			const watchedAt = watchedDate(body.watchedAt);
			const mediaFile = await findMediaFileForTitle(metadataId, body.mediaFileId, body.episodeId);
			if (!mediaFile) {
				throw new DomainError("validation", "Media file or episode does not belong to the title", {
					code: body.episodeId ? "history.entry.episode_mismatch" : "history.entry.media_mismatch",
				});
			}

			const recorded = await unitOfWorkRepository.run((tx) =>
				watchedHistoryRepository.recordViewing(
					{
						profileId,
						mediaFileId: mediaFile.id,
						durationWatched: mediaFile.duration ?? 0,
						isFullWatch: true,
						watchedAt,
					},
					tx,
				),
			);
			if (recorded.created) {
				recordAuditSafe(
					{
						action: "create",
						resourceType: "watched_history",
						resourceId: recorded.id,
						after: { metadataId, profileId, mediaFileId: mediaFile.id, watchedAt: watchedAt.toISOString(), isFullWatch: true },
						context,
					},
					titleHistoryService.logger,
				);
				invalidateProfileCaches(profileId);
			}

			return { success: true };
		});
	},

	async removeViewing(
		metadataId: string,
		historyId: string,
		profileId: string | undefined,
		context?: AdminAuditContext,
	): Promise<{ success: true }> {
		return await runSafely(titleHistoryService, "removeViewing", async () => {
			assertProfileId(profileId);
			const row = await findViewingForTitle(profileId, metadataId, historyId);
			if (!row) throw entryNotFound(historyId);
			if (!(await watchedHistoryRepository.deleteViewing(profileId, historyId))) throw entryNotFound(historyId);

			recordAuditSafe(
				{
					action: "delete",
					resourceType: "watched_history",
					resourceId: historyId,
					before: { metadataId, profileId, ...row, watchedAt: row.watchedAt.toISOString() },
					context,
				},
				titleHistoryService.logger,
			);
			invalidateProfileCaches(profileId);

			return { success: true };
		});
	},

	/** Marks a title unwatched for the profile by removing every viewing row it holds. */
	async clearViewings(metadataId, profileId, context) {
		return await runSafely(titleHistoryService, "clearViewings", async () => {
			assertProfileId(profileId);
			if (!(await titleExists(metadataId))) throw titleNotFound(metadataId);

			const rows = await watchedHistoryRepository.findViewingsForTitle(profileId, metadataId);
			await watchedHistoryRepository.deleteViewings(
				profileId,
				rows.map((row) => row.id),
			);
			recordAuditSafe(
				{
					action: "delete",
					resourceType: "watched_history",
					resourceId: metadataId,
					before: rows.map((row) => ({
						id: row.id,
						mediaFileId: row.mediaFileId,
						watchedAt: row.watchedAt.toISOString(),
						durationWatched: row.durationWatched,
						isFullWatch: row.isFullWatch,
					})),
					context,
				},
				titleHistoryService.logger,
			);
			invalidateProfileCaches(profileId);

			return { removed: rows.length };
		});
	},
};
