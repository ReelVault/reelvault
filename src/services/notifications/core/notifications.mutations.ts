import { serverConfig } from "@/config/server/server.config";
import { notificationsRepository } from "@/repositories/notifications/notifications.repository";
import type { FanoutRecipient } from "@/services/notifications/delivery/notification-fanout.service";
import { invalidateProfileResponseBodies, invalidateResponseBodies } from "@/utils/cache/response-body.cache";
import { assertUserId, DomainError } from "@/utils/errors/domain.errors";

import { unreadCountCache, unreadCountKey } from "./unread-count.cache";

export async function markRead(id: string, userId?: string, profileId?: string, read = true): Promise<{ success: true }> {
	assertUserId(userId);
	let updated: boolean;
	if (read) {
		updated = await notificationsRepository.markReadForRecipient(id, userId, profileId);
	} else {
		updated = await notificationsRepository.markUnreadForRecipient(id, userId, profileId);
	}
	if (!updated) {
		throw new DomainError("forbidden", "Notification is not available to this account or profile", {
			code: "notification.access_denied",
			params: { notificationId: id },
		});
	}

	invalidateFor(userId, profileId);

	return { success: true };
}

/**
 * Batch status change. `read` selects the direction (defaults to read) and
 * applies to both `all` and `ids` — previously the flag was ignored, so a
 * client asking to mark notifications unread marked them read instead.
 */
export async function updateStatus(
	params: { ids?: string[] | undefined; all?: boolean | undefined; read?: boolean | undefined; type?: string | undefined },
	userId?: string,
	profileId?: string,
): Promise<{ success: true }> {
	assertUserId(userId);
	const read = params.read ?? true;

	if (params.all) {
		await notificationsRepository.markAllForRecipient(userId, profileId, params.type, read);
	} else if (params.ids && params.ids.length > 0) {
		await notificationsRepository.markBatchForRecipient(params.ids, userId, profileId, read);
	}

	invalidateFor(userId, profileId);

	return { success: true as const };
}

/** Removes notifications from the caller's own list; ids that belong to another recipient are ignored. */
export async function deleteNotifications(ids: string[], userId?: string, profileId?: string): Promise<{ deleted: number }> {
	assertUserId(userId);
	const deleted = await notificationsRepository.deleteBatchForRecipient(ids, userId, profileId);
	invalidateFor(userId, profileId);

	return { deleted };
}

/**
 * Per-plugin flood guard: throw (instead of silently dropping) so the
 * plugin learns its notifications are not being delivered.
 */
export async function pluginNotificationSlots(sourcePluginId: string): Promise<number> {
	const startOfDay = new Date();
	startOfDay.setHours(0, 0, 0, 0);
	const createdToday = await notificationsRepository.countCreatedByPluginSince(sourcePluginId, startOfDay);

	return Math.max(0, serverConfig.plugins.notifications.maxPerDayPerPlugin - createdToday);
}

/** Drops the unread-count entry and any cached notification bodies for the recipient. */
export function invalidateFor(userId: string, profileId?: string): void {
	// Account-level rows are counted in every profile key of this user, so an
	// account write drops the whole count cache instead of leaving profile keys stale.
	if (profileId) unreadCountCache.delete(unreadCountKey(userId, profileId));
	else unreadCountCache.clear();
	if (profileId) invalidateProfileResponseBodies(profileId);
	else invalidateResponseBodies();
}

/** One invalidation per fan-out event: account bodies in one flush, profile bodies by indexed profile. */
export function invalidateForBatch(recipients: readonly FanoutRecipient[]): void {
	const profiles = new Set<string>();
	let accountScoped = false;
	for (const recipient of recipients) {
		if (recipient.profileId) {
			unreadCountCache.delete(unreadCountKey(recipient.userId, recipient.profileId));
			profiles.add(recipient.profileId);
		} else {
			accountScoped = true;
		}
	}

	if (accountScoped) {
		unreadCountCache.clear();
		invalidateResponseBodies();

		return;
	}

	for (const profileId of profiles) invalidateProfileResponseBodies(profileId);
}
