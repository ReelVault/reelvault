import type { Notification, NotificationTypesResponse } from "@reelvault/sdk/common";

import { createPageResponse, type DefinedPage, resolvePageParams } from "@/integrations/drizzle-orm/query/pagination.utils";
import { notificationsRepository } from "@/repositories/notifications/notifications.repository";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { assertUserId } from "@/utils/errors/domain.errors";

import { unreadCountCache, unreadCountKey } from "./unread-count.cache";

type NotificationRow = Awaited<ReturnType<typeof notificationsRepository.findForRecipient>>[number];

/** The stored row fills the SDK notification DTO: timestamps serialize to ISO at this boundary. */
function toNotification(row: NotificationRow): Notification {
	return {
		...row,
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
		readAt: row.readAt?.toISOString() ?? null,
	};
}

/** Notification types the profile has muted; none without a profile. */
export async function mutedTypesFor(profileId?: string): Promise<string[]> {
	if (!profileId) return [];

	return await profilePreferencesRepository.getMutedNotificationTypes({ profileId });
}

export async function getAll(userId?: string, profileId?: string, unreadOnly = false, limit?: number): Promise<Notification[]> {
	assertUserId(userId);

	const rows = await notificationsRepository.findForRecipient(userId, profileId, unreadOnly, limit, await mutedTypesFor(profileId));

	return rows.map((row) => toNotification(row));
}

/** One page of notifications, filtered by read state and type; the total counts the same filter. */
export async function getPage(
	query: { page?: number | undefined; limit?: number | undefined; unreadOnly?: boolean | undefined; type?: string | undefined },
	userId?: string,
	profileId?: string,
): Promise<DefinedPage<Notification>> {
	assertUserId(userId);
	const pagination = resolvePageParams(query, { defaultLimit: 25, maxLimit: 100 });
	const filters = {
		userId,
		profileId,
		unreadOnly: query.unreadOnly ?? false,
		excludedTypes: await mutedTypesFor(profileId),
		limit: pagination.limit,
		offset: pagination.offset,
	};
	// The unread cache counts exactly this filter (recipient + unread, no type or muted
	// exclusion); every other page keeps its exact COUNT total.
	if (filters.unreadOnly && !query.type && filters.excludedTypes.length === 0) {
		const [total, data] = await Promise.all([
			unreadCountCache.getOrSet(unreadCountKey(userId, profileId), () => notificationsRepository.countUnread(userId, profileId)),
			notificationsRepository.findPageRowsForRecipient(filters),
		]);

		return createPageResponse({ total, pagination, data: data.map((row) => toNotification(row)) });
	}

	const result = await notificationsRepository.findPageForRecipient({ ...filters, type: query.type });

	return createPageResponse({ total: result.total, pagination, data: result.data.map((row) => toNotification(row)) });
}

/** The distinct types among the caller's notifications, sorted, scoped by the same owner/profile rule as the list. */
export async function getTypes(userId?: string, profileId?: string): Promise<NotificationTypesResponse> {
	assertUserId(userId);

	return { types: await notificationsRepository.findTypesForRecipient(userId, profileId) };
}

export async function getUnreadCount(userId?: string, profileId?: string): Promise<{ count: number }> {
	assertUserId(userId);
	const key = unreadCountKey(userId, profileId);
	const excludedTypes = await mutedTypesFor(profileId);
	// The cache keys the recipient only, so a profile with muted types is counted live.
	let count: number;
	if (excludedTypes.length > 0) {
		count = await notificationsRepository.countUnread(userId, profileId, excludedTypes);
	} else {
		count = await unreadCountCache.getOrSet(key, () => notificationsRepository.countUnread(userId, profileId));
	}

	return { count };
}
