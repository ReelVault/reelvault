import type {
	CursorPaginationQuery,
	FieldsQuery,
	PaginatedResponse,
	SelectFields,
	WatchedHistoryFilters,
	WatchedHistorySorting,
	WatchedHistoryWithRelations,
} from "@reelvault/sdk/common";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { watchedHistoryRepository } from "@/repositories/users/watched-history/watched-history.repository";
import {
	clearProfileInsights,
	invalidateProfileCaches,
	profileInsightsCache,
	wrappedInsightsCache,
} from "@/services/users/profiles/cache-invalidation.cache";
import { contentRatingPolicyForProfile } from "@/services/users/ratings/content-rating.service";
import { assertProfileId } from "@/utils/errors/domain.errors";
import { assertPaginationMode } from "@/utils/http/pagination.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { watchedHistoryLog } from "./watched-history.logger";

export function clearCache(profileId?: string): void {
	if (profileId) {
		clearProfileInsights(profileId);
	} else {
		profileInsightsCache.clear();
		wrappedInsightsCache.clear();
	}
}

export async function getAll<F extends string>(
	query: CursorPaginationQuery & FieldsQuery<F> & WatchedHistoryFilters & WatchedHistorySorting,
	profileId?: string,
): Promise<PaginatedResponse<SelectFields<WatchedHistoryWithRelations, F>>> {
	return await runSafely(watchedHistoryLog, "getAll", async () => {
		assertProfileId(profileId);
		assertPaginationMode(query);
		const fields = parseFields({ fields: query.fields });
		// Keyset and offset pages both filter before slicing: a play of an
		// excluded title can never consume a slot or inflate the total.
		const contentRatingPolicy = await contentRatingPolicyForProfile(profileId);
		const page = await watchedHistoryRepository.findPage(profileId, {
			...query,
			...(contentRatingPolicy ? { contentRatingPolicy } : {}),
		});

		return { ...page, data: page.data.map((row) => applyFields(row, fields)) };
	});
}

export async function isWatched(metadataId: string, profileId?: string): Promise<{ watched: boolean }> {
	return await runSafely(watchedHistoryLog, "isWatched", async () => {
		assertProfileId(profileId);
		const watched = await watchedHistoryRepository.isWatched(profileId, metadataId);

		return { watched };
	});
}

export async function clear(profileId?: string): Promise<{ success: true }> {
	return await runSafely(watchedHistoryLog, "clearHistory", async () => {
		assertProfileId(profileId);
		await watchedHistoryRepository.clearForProfile(profileId);
		invalidateProfileCaches(profileId);

		return { success: true };
	});
}
