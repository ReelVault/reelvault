import type {
	CreateNotification,
	Notification,
	NotificationTypesResponse,
	PaginatedResponse,
	RealtimePayload,
} from "@reelvault/sdk/common";
import { serverConfig } from "@/config/server/server.config";
import { createPageResponse, resolvePageParams } from "@/integrations/drizzle-orm/query/pagination.utils";
import { realtimeService } from "@/modules/realtime/realtime.service";
import {
	dispatchNotificationToChannels,
	hasNotificationChannels,
	type NotificationChannelFailure,
} from "@/plugins/runtime/notification-channel.registry";
import {
	type NotificationDeliveryInsert,
	notificationDeliveriesRepository,
} from "@/repositories/notifications/notification-deliveries.repository";
import { notificationsRepository } from "@/repositories/notifications/notifications.repository";
import { playbackRepository } from "@/repositories/playback/playback.repository";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { usersRepository } from "@/repositories/users/users.repository";
import { watchlistRepository } from "@/repositories/users/watchlist.repository";
import { notificationCoalescer, summarizeCoalescedItems } from "@/services/notifications/coalescer/notification-coalescer.service";
import type { CoalesceItem } from "@/services/notifications/coalescer/notification-coalescer.types";
import { decideDeliveryAction, readNotificationDeliverySettings } from "@/services/notifications/delivery/notification-delivery.policy";
import {
	buildDeliveriesForEvent,
	buildDeliveryRows,
	loadPushTargetsForRecipient,
	NotificationDeliveryWorker,
} from "@/services/notifications/delivery/notification-delivery.worker";
import {
	collectRecipients,
	createForRecipientsFanout,
	createUserNotificationFanout,
	type FanoutRecipient,
	pluginNotificationQuotaError,
} from "@/services/notifications/delivery/notification-fanout.service";
import { webhookRoutedForType } from "@/services/notifications/delivery/notification-webhook.service";
import { assertPluginNotificationType } from "@/services/notifications/preferences/notification-categories.policy";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { detach } from "@/utils/async/promise.utils";
import { invalidateProfileResponseBodies, invalidateResponseBodies } from "@/utils/cache/response-body.cache";
import { assertUserId, DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { runBeforeNotificationCreate } from "./notification-create.hooks";
import {
	type BufferedNotification,
	episodeLabel,
	type NotificationEvent,
	newEpisodeNotification,
	toNotificationEvent,
	toPluginNotificationCreatedPayload,
	toRealtimePayload,
} from "./notification-event.utils";
import { unreadCountCache, unreadCountKey } from "./unread-count.cache";

export type { NotificationEvent } from "./notification-event.utils";

const DIGEST_NOTIFICATION_CODE = "notification.digest";
const DIGEST_NOTIFICATION_TITLE = "notification.digest";

class NotificationsService {
	readonly serviceName = "NotificationsService";
	readonly logger = createLogger("NotificationsService");

	private readonly deliveryWorker: NotificationDeliveryWorker;

	constructor() {
		this.deliveryWorker = new NotificationDeliveryWorker({
			publishDigestGroup: (items, deliveryIds) => this.publishDigestGroup(items, deliveryIds),
			publishQueuedItems: (items, deliveryIds) => this.publishQueuedItems(items, deliveryIds),
		});
	}

	/** Starts the durable outbox poller; boot calls it once the database and plugins are ready. */
	startNotificationDeliveries(): void {
		this.deliveryWorker.start();
	}

	/** Stops the poller and waits for the drain in flight; rows not yet sent stay pending for the next start. */
	async stopNotificationDeliveries(): Promise<void> {
		await this.deliveryWorker.stop();
	}

	/** Drains every delivery due at `now`; the poller calls this on its interval, tests call it with a later instant. */
	async drainPendingDeliveries(now: Date = new Date()): Promise<void> {
		await this.deliveryWorker.drainDue(now);
	}

	/** Returns every parked failed delivery to pending with a fresh attempt budget and drains what is due. */
	async replayFailedDeliveries(now: Date = new Date()): Promise<number> {
		return await this.deliveryWorker.replayFailed(now);
	}

	/** Stores one notification; returns its id, or `null` when a plugin muted it before it was stored. */
	async create(
		notification: CreateNotification,
		options?: { skipOwnershipCheck?: boolean | undefined; sourcePluginId?: string | undefined },
	): Promise<string | null> {
		return await runSafely(this, "create", async () => {
			if (!options?.skipOwnershipCheck) {
				await this.assertProfileBelongsToUser(notification.userId, notification.profileId);
			}

			const sourcePluginId = options?.sourcePluginId ?? null;
			assertPluginNotificationType(notification.type, sourcePluginId);
			const candidate = await runBeforeNotificationCreate(notification);
			if (candidate === null) return null;
			if (sourcePluginId && (await this.pluginNotificationSlots(sourcePluginId)) <= 0) {
				throw pluginNotificationQuotaError(sourcePluginId);
			}

			const now = new Date();
			const id = Bun.randomUUIDv7();
			const event: NotificationEvent = {
				id,
				userId: notification.userId,
				profileId: notification.profileId,
				type: notification.type,
				title: candidate.title,
				message: candidate.message ?? null,
				data: candidate.data ?? {},
				link: notification.link ?? null,
				sourcePluginId,
			};
			const muted = await this.mutedTypesFor(notification.profileId);
			const decision = decideDeliveryAction({
				type: notification.type,
				sourcePluginId,
				mutedTypes: muted,
				settings: readNotificationDeliverySettings(),
				now,
			});
			const deliveries = await buildDeliveriesForEvent({ event, decision, mutedTypes: muted, now });

			await notificationsRepository.createWithDeliveries(
				{
					id,
					userId: notification.userId,
					profileId: notification.profileId ?? null,
					type: notification.type,
					title: candidate.title,
					message: candidate.message ?? null,
					data: candidate.data ?? {},
					link: notification.link ?? null,
					sourcePluginId,
				},
				deliveries,
			);

			this.invalidateFor(notification.userId, notification.profileId ?? undefined);
			if (decision.action === "deliver") {
				this.emitLive(event, muted);
				this.deliveryWorker.nudge();
			}

			return id;
		});
	}

	/** Live delivery of a stored notification: plugin listeners, external channels and the realtime socket. */
	private emitLive(event: NotificationEvent, mutedTypes: readonly string[]): void {
		this.emitNotificationCreated(event);
		this.sendRealtimeCreated(event, toRealtimePayload(event), mutedTypes);
	}

	/** Creates the coalesced digest notification and retires its window rows in the same transaction. */
	private async publishDigestGroup(items: readonly BufferedNotification[], deliveryIds: readonly string[]): Promise<void> {
		const [first] = items;
		if (!first) {
			await notificationDeliveriesRepository.complete(deliveryIds, new Date());

			return;
		}

		const summary = summarizeCoalescedItems(items);
		const now = new Date();
		const muted = await this.mutedTypesFor(first.profileId);
		const event: NotificationEvent = {
			id: Bun.randomUUIDv7(),
			userId: first.userId,
			profileId: first.profileId,
			type: "notification_digest",
			title: DIGEST_NOTIFICATION_TITLE,
			message: null,
			link: first.link,
			data: {
				code: DIGEST_NOTIFICATION_CODE,
				category: first.category,
				count: summary.count,
				counts: summary.counts,
				sample: summary.sample,
			},
			sourcePluginId: null,
		};
		const deliveries = await buildDeliveriesForEvent({ event, decision: { action: "deliver", delayMs: 0 }, mutedTypes: muted, now });

		await notificationsRepository.createWithDeliveries(
			{
				id: event.id,
				userId: first.userId,
				profileId: first.profileId ?? null,
				type: event.type,
				title: event.title,
				message: null,
				data: event.data,
				link: event.link,
				sourcePluginId: null,
			},
			deliveries,
			deliveryIds,
		);

		this.invalidateFor(first.userId, first.profileId);
		try {
			this.emitLive(event, muted);
		} catch (error) {
			this.logger.warn("Could not deliver a notification digest", { error });
		}
	}

	/**
	 * Quiet-hours items kept for later, delivered as their original notifications. One window shares one
	 * user/profile/category key, so the muted types and push devices are read once for the whole window, and
	 * the external rows are queued in one transaction that also retires the window rows.
	 */
	private async publishQueuedItems(items: readonly BufferedNotification[], deliveryIds: readonly string[]): Promise<void> {
		const [first] = items;
		if (!first) {
			await notificationDeliveriesRepository.complete(deliveryIds, new Date());

			return;
		}

		const mutedTypes = await this.mutedTypesFor(first.profileId);
		const now = new Date();
		const sharedTargets = await loadPushTargetsForRecipient({ userId: first.userId, profileId: first.profileId, type: first.type });
		const deliveries: NotificationDeliveryInsert[] = [];
		for (const item of items) {
			const event = toNotificationEvent(item);
			deliveries.push(
				...buildDeliveryRows({
					event,
					decision: { action: "deliver", delayMs: 0 },
					pushTargets: mutedTypes.includes(item.type) ? [] : sharedTargets,
					webhookRouted: webhookRoutedForType(item.type, item.sourcePluginId ?? null),
					now,
				}),
			);
		}
		await notificationDeliveriesRepository.insertBatchCompleting(deliveries, deliveryIds, now);

		for (const item of items) {
			try {
				this.emitLive(toNotificationEvent(item), mutedTypes);
			} catch (error) {
				this.logger.warn("Could not deliver a queued notification", { error });
			}
		}
	}

	/** Live delivery of a created notification: to its profile (unless muted there), or to the account. */
	private sendRealtimeCreated(
		recipient: { userId: string; profileId?: string | undefined; type: string },
		payload: RealtimePayload<"notification:created">,
		mutedTypes: readonly string[],
	): void {
		if (!recipient.profileId) {
			realtimeService.sendToUser(recipient.userId, "notification:created", payload);

			return;
		}

		// A muted type still exists for the profile's list and plugins; it just does not interrupt with a live event.
		if (mutedTypes.includes(recipient.type)) return;

		realtimeService.sendToProfile(recipient.profileId, "notification:created", payload);
	}

	/**
	 * Per-plugin flood guard: throw (instead of silently dropping) so the
	 * plugin learns its notifications are not being delivered.
	 */
	private async pluginNotificationSlots(sourcePluginId: string): Promise<number> {
		const startOfDay = new Date();
		startOfDay.setHours(0, 0, 0, 0);
		const createdToday = await notificationsRepository.countCreatedByPluginSince(sourcePluginId, startOfDay);

		return Math.max(0, serverConfig.plugins.notifications.maxPerDayPerPlugin - createdToday);
	}

	/** Notification types the profile has muted; none without a profile. */
	private async mutedTypesFor(profileId?: string): Promise<string[]> {
		if (!profileId) return [];

		return await profilePreferencesRepository.getMutedNotificationTypes({ profileId });
	}

	async getAll(userId?: string, profileId?: string, unreadOnly = false, limit?: number): Promise<Notification[]> {
		return await runSafely(this, "getAll", async () => {
			assertUserId(userId);

			return await notificationsRepository.findForRecipient(userId, profileId, unreadOnly, limit, await this.mutedTypesFor(profileId));
		});
	}

	/** One page of notifications, filtered by read state and type; the total counts the same filter. */
	async getPage(
		query: { page?: number | undefined; limit?: number | undefined; unreadOnly?: boolean | undefined; type?: string | undefined },
		userId?: string,
		profileId?: string,
	): Promise<PaginatedResponse<Notification>> {
		return await runSafely(this, "getPage", async () => {
			assertUserId(userId);
			const pagination = resolvePageParams(query, { defaultLimit: 25, maxLimit: 100 });
			const filters = {
				userId,
				profileId,
				unreadOnly: query.unreadOnly ?? false,
				excludedTypes: await this.mutedTypesFor(profileId),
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

				return createPageResponse({ total, pagination, data });
			}

			const result = await notificationsRepository.findPageForRecipient({ ...filters, type: query.type });

			return createPageResponse({ total: result.total, pagination, data: result.data });
		});
	}

	/** The distinct types among the caller's notifications, sorted, scoped by the same owner/profile rule as the list. */
	async getTypes(userId?: string, profileId?: string): Promise<NotificationTypesResponse> {
		return await runSafely(this, "getTypes", async () => {
			assertUserId(userId);

			return { types: await notificationsRepository.findTypesForRecipient(userId, profileId) };
		});
	}

	async getUnreadCount(userId?: string, profileId?: string): Promise<{ count: number }> {
		return await runSafely(this, "getUnreadCount", async () => {
			assertUserId(userId);
			const key = unreadCountKey(userId, profileId);
			const excludedTypes = await this.mutedTypesFor(profileId);
			// The cache keys the recipient only, so a profile with muted types is counted live.
			let count: number;
			if (excludedTypes.length > 0) {
				count = await notificationsRepository.countUnread(userId, profileId, excludedTypes);
			} else {
				count = await unreadCountCache.getOrSet(key, () => notificationsRepository.countUnread(userId, profileId));
			}

			return { count };
		});
	}

	async markRead(id: string, userId?: string, profileId?: string, read = true): Promise<{ success: true }> {
		return await runSafely(this, "markRead", async () => {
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

			this.invalidateFor(userId, profileId);

			return { success: true };
		});
	}

	/**
	 * Batch status change. `read` selects the direction (defaults to read) and
	 * applies to both `all` and `ids` — previously the flag was ignored, so a
	 * client asking to mark notifications unread marked them read instead.
	 */
	async updateStatus(
		params: { ids?: string[] | undefined; all?: boolean | undefined; read?: boolean | undefined; type?: string | undefined },
		userId?: string,
		profileId?: string,
	): Promise<{ success: true }> {
		return await runSafely(this, "updateStatus", async () => {
			assertUserId(userId);
			const read = params.read ?? true;

			if (params.all) {
				await notificationsRepository.markAllForRecipient(userId, profileId, params.type, read);
			} else if (params.ids && params.ids.length > 0) {
				await notificationsRepository.markBatchForRecipient(params.ids, userId, profileId, read);
			}

			this.invalidateFor(userId, profileId);

			return { success: true as const };
		});
	}

	/** Removes notifications from the caller's own list; ids that belong to another recipient are ignored. */
	async deleteNotifications(ids: string[], userId?: string, profileId?: string): Promise<{ deleted: number }> {
		return await runSafely(this, "deleteNotifications", async () => {
			assertUserId(userId);
			const deleted = await notificationsRepository.deleteBatchForRecipient(ids, userId, profileId);
			this.invalidateFor(userId, profileId);

			return { deleted };
		});
	}

	/** Drops the unread-count entry and any cached notification bodies for the recipient. */
	private invalidateFor(userId: string, profileId?: string): void {
		// Account-level rows are counted in every profile key of this user, so an
		// account write drops the whole count cache instead of leaving profile keys stale.
		if (profileId) unreadCountCache.delete(unreadCountKey(userId, profileId));
		else unreadCountCache.clear();
		if (profileId) invalidateProfileResponseBodies(profileId);
		else invalidateResponseBodies();
	}

	/** One invalidation per fan-out event: account bodies in one flush, profile bodies by indexed profile. */
	private invalidateForBatch(recipients: readonly FanoutRecipient[]): void {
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

	async notifyNewEpisode(input: {
		metadataId: string;
		showTitle: string;
		seasonNumber: number;
		episodeNumber: number;
		episodeTitle?: string | undefined;
	}): Promise<void> {
		await this.notifyNewEpisodes({
			metadataId: input.metadataId,
			showTitle: input.showTitle,
			episodes: [{ seasonNumber: input.seasonNumber, episodeNumber: input.episodeNumber, episodeTitle: input.episodeTitle }],
		});
	}

	/** One notification for a single new episode; one digest when a scan adds many episodes of a show. */
	async notifyNewEpisodes(input: {
		metadataId: string;
		showTitle: string;
		episodes: ReadonlyArray<{ seasonNumber: number; episodeNumber: number; episodeTitle?: string | undefined }>;
	}): Promise<void> {
		await runSafely(this, "notifyNewEpisodes", async () => {
			if (input.episodes.length === 0) return;

			const [viewers, watchlistUsers] = await Promise.all([
				playbackRepository.findViewerProfilesByMetadataId(input.metadataId),
				watchlistRepository.findProfilesByMetadataId(input.metadataId),
			]);
			const recipients = [...collectRecipients([...viewers, ...watchlistUsers]).values()];
			if (recipients.length === 0) return;

			const candidates: CoalesceItem[] = input.episodes.map((episode) => ({
				itemKey: `${episode.seasonNumber}:${episode.episodeNumber}`,
				label: episodeLabel(episode.seasonNumber, episode.episodeNumber),
			}));
			const outcome = notificationCoalescer.coalesce(`new_episode:${input.metadataId}`, candidates);
			if (outcome.status === "suppressed") return;

			const notification = newEpisodeNotification(input, outcome);
			if (!notification) return;
			try {
				await this.createForRecipients(recipients, notification);
			} catch (error) {
				// Never delivered: forget the keys or the window suppresses them.
				notificationCoalescer.forgetOutcome(`new_episode:${input.metadataId}`, outcome);
				throw error;
			}
		});
	}

	/** Stores one notification per recipient and emits exactly the same live events for singles and digests. */
	private async createForRecipients(
		recipients: Array<{ userId: string; profileId: string }>,
		notification: { type: string; title: string; link: string; data: Record<string, unknown> },
	): Promise<void> {
		await createForRecipientsFanout(
			{
				emitLive: (event, mutedTypes) => this.emitLive(event, mutedTypes),
				nudgeDeliveries: () => this.deliveryWorker.nudge(),
				invalidateFor: (userId, profileId) => this.invalidateFor(userId, profileId),
			},
			recipients,
			notification,
		);
	}

	/**
	 * Publishes a created notification to plugin listeners and external delivery
	 * channels. Realtime delivery stays with each caller — the batch
	 * new-episode path predates it.
	 */
	private emitNotificationCreated(notification: NotificationEvent): void {
		if (pluginEventBus.hasSubscribers("notification.created")) {
			pluginEventBus.publish("notification.created", toPluginNotificationCreatedPayload(notification));
		}

		// External channels are best-effort: delivery runs detached so a slow
		// channel never delays the API response (registry contains per-channel
		// error isolation). Push and webhook delivery are durable outbox rows
		// the delivery worker drains, so they are not dispatched from here.
		if (hasNotificationChannels()) {
			const { id, userId, profileId, type, title, message, link, data } = notification;
			detach(dispatchNotificationToChannels({ id, userId, profileId, type, title, message, link, data }));
		}
	}

	private async assertProfileBelongsToUser(userId: string, profileId?: string): Promise<void> {
		if (!profileId) return;

		const profile = await profilesRepository.findByUserAndId(userId, profileId);
		if (!profile) {
			throw new DomainError("forbidden", "Notification profile does not belong to the user", {
				code: "profile.not_owned",
				params: { profileId, userId },
			});
		}
	}

	/** Host-generated (no plugin attribution), so the report does not count against the plugin's daily limit. */
	async notifyAdministratorsOfChannelFailure(failure: NotificationChannelFailure): Promise<void> {
		await this.createForAdministrators({
			type: "notification_channel_failed",
			title: `Notification channel ${failure.channelId} of ${failure.pluginId} stopped delivering`,
			message: failure.message,
			data: { pluginId: failure.pluginId, channelId: failure.channelId },
		});
	}

	/** Fan-out shares the ownership, quota, delivery and invalidation rules of a single create. */
	async createForUsers(
		userIds: readonly string[],
		notification: Omit<CreateNotification, "userId">,
		options?: { sourcePluginId?: string | undefined; skipOwnershipCheck?: boolean | undefined },
	): Promise<number> {
		assertPluginNotificationType(notification.type, options?.sourcePluginId);

		return await createUserNotificationFanout(
			{
				assertProfileBelongsToUser: (userId, profileId) => this.assertProfileBelongsToUser(userId, profileId),
				beforeCreate: (candidate) => runBeforeNotificationCreate(candidate),
				pluginNotificationSlots: (pluginId) => this.pluginNotificationSlots(pluginId),
				emitLive: (event, mutedTypes) => this.emitLive(event, mutedTypes),
				nudgeDeliveries: () => this.deliveryWorker.nudge(),
				invalidateForBatch: (recipients) => this.invalidateForBatch(recipients),
			},
			userIds,
			notification,
			options,
		);
	}

	/**
	 * Sends the same notification to every administrator. A recipient that fails does not stop the others; the
	 * first failure is rethrown once every administrator has been tried. Returns how many administrators were
	 * notified.
	 */
	async createForAdministrators(
		notification: Omit<CreateNotification, "userId" | "profileId">,
		options?: { sourcePluginId?: string | undefined; skipOwnershipCheck?: boolean | undefined },
	): Promise<number> {
		const admins = await usersRepository.findAllAdministrators();

		return await this.createForUsers(
			admins.map((admin) => admin.id),
			notification,
			options,
		);
	}
}

export const notificationsService = new NotificationsService();

/**
 * Tells the administrators once that a notification channel stopped delivering, with its error. Best-effort:
 * a failed report is logged, never left as an unhandled rejection. Registered on the channel registry at boot.
 */
export async function reportChannelFailureToAdministrators(failure: NotificationChannelFailure): Promise<void> {
	try {
		await notificationsService.notifyAdministratorsOfChannelFailure(failure);
	} catch (error) {
		notificationsService.logger.warn("Could not report a failing notification channel", {
			pluginId: failure.pluginId,
			channelId: failure.channelId,
			error,
		});
	}
}
