import type { CreateNotification, Notification, PaginatedResponse, RealtimePayload } from "@reelvault/sdk/common";
import { serverConfig } from "@/config/server/server.config";
import { createPageResponse, resolvePageParams } from "@/integrations/drizzle-orm/query/pagination.utils";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { dispatchNotificationToChannels, type NotificationChannelFailure } from "@/plugins/runtime/notification-channel.registry";
import { notificationsRepository } from "@/repositories/notifications.repository";
import { playbackRepository } from "@/repositories/playback.repository";
import { profilePreferencesRepository } from "@/repositories/profile-preferences.repository";
import { profilesRepository } from "@/repositories/profiles.repository";
import { usersRepository } from "@/repositories/users.repository";
import { watchlistRepository } from "@/repositories/watchlist.repository";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { assertUserId, DomainError } from "@/utils/domain.errors";
import { createLogger } from "@/utils/logger.utils";
import { MemoryCache } from "@/utils/memory.cache";
import { detach } from "@/utils/promise.utils";
import { invalidateProfileResponseBodies, invalidateResponseBodies } from "@/utils/response-body.cache";
import { runSafely } from "@/utils/safe-execute.utils";
import { assertPluginNotificationType, categoryForNotification } from "./notification-categories.policy";
import { notificationCoalescer } from "./notification-coalescer.service";
import type { CoalesceItem } from "./notification-coalescer.types";
import { type BufferedNotification, type DigestNotification, NotificationDeliveryBuffer } from "./notification-delivery.buffer";
import { type DeliveryDecision, decideDeliveryAction, readNotificationDeliverySettings } from "./notification-delivery.policy";
import {
	createForRecipientsFanout,
	createUserNotificationFanout,
	type FanoutRecipient,
	pluginNotificationQuotaError,
} from "./notification-fanout.service";
import { parseMutedNotificationTypes } from "./notification-mute.utils";
import { dispatchWebhookCatching } from "./notification-webhook.service";
import { dispatchPushCatching } from "./push-delivery.service";

// Clients poll unread-count on an interval; a short TTL absorbs the poll storm
// and every mutation below invalidates eagerly, so badge updates stay immediate.
const UNREAD_COUNT_CACHE_TTL_MS = 5_000;
const UNREAD_COUNT_CACHE_MAX = 2_000;
const unreadCountCache = new MemoryCache<number>({
	ttlMs: UNREAD_COUNT_CACHE_TTL_MS,
	maxSize: UNREAD_COUNT_CACHE_MAX,
	name: "notifications.unreadCount",
});

function unreadCountKey(userId: string, profileId?: string): string {
	return profileId ? `${userId}:${profileId}` : userId;
}

/** Stable, human-readable digest sample entry, e.g. `S01E02`. */
function episodeLabel(season: number, episode: number): string {
	return `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
}

/** The one created-notification shape the plugin bus, delivery channels and realtime derive from. */
export interface NotificationEvent {
	id: string;
	userId: string;
	profileId?: string | undefined;
	type: string;
	title: string;
	message: string | null;
	link: string | null;
	data: Record<string, unknown>;
	sourcePluginId?: string | null | undefined;
}

/** Realtime clients get the notification without the plugin attribution or the full data blob. */
function toRealtimePayload(event: NotificationEvent): RealtimePayload<"notification:created"> {
	const { id, userId, profileId, type, title, message, link } = event;

	return { id, userId, profileId, type, title, message, link };
}

/** The distinct profiles behind a set of viewer and watchlist rows. */
function collectRecipients(items: Array<{ userId: string; profileId: string | null }>): Map<string, { userId: string; profileId: string }> {
	const recipients = new Map<string, { userId: string; profileId: string }>();
	for (const item of items) {
		if (item.profileId && item.userId && !recipients.has(item.profileId)) {
			recipients.set(item.profileId, { userId: item.userId, profileId: item.profileId });
		}
	}

	return recipients;
}

class NotificationsService {
	readonly serviceName = "NotificationsService";
	readonly logger = createLogger("NotificationsService");

	private readonly deliveryBuffer: NotificationDeliveryBuffer;
	/** Buffered deliveries still running, so shutdown can wait for the ones it triggers. */
	private readonly pendingDeliveries = new Set<Promise<void>>();

	constructor() {
		this.deliveryBuffer = new NotificationDeliveryBuffer(
			(digest) => detach(this.deliver(this.publishDigest(digest), "Could not deliver a notification digest")),
			(item) => detach(this.deliver(this.deliverQueuedItem(item), "Could not deliver a queued notification")),
		);
	}

	/** Delivers the digests and quiet-hours items still waiting in memory, and resolves once those deliveries settle. */
	async flushPendingDeliveries(): Promise<void> {
		this.deliveryBuffer.flushAll();
		await Promise.allSettled(this.pendingDeliveries);
	}

	/** Keeps a buffered delivery in `pendingDeliveries` until it settles, logging a failure instead of rejecting. */
	private async deliver(work: Promise<void>, failure: string): Promise<void> {
		this.pendingDeliveries.add(work);
		try {
			await work;
		} catch (error) {
			this.logger.warn(failure, { error });
		} finally {
			this.pendingDeliveries.delete(work);
		}
	}

	async create(
		notification: CreateNotification,
		options?: { skipOwnershipCheck?: boolean | undefined; sourcePluginId?: string | undefined },
	): Promise<string> {
		return await runSafely(this, "create", async () => {
			if (!options?.skipOwnershipCheck) {
				await this.assertProfileBelongsToUser(notification.userId, notification.profileId);
			}

			const sourcePluginId = options?.sourcePluginId ?? null;
			assertPluginNotificationType(notification.type, sourcePluginId);
			if (sourcePluginId && (await this.pluginNotificationSlots(sourcePluginId)) <= 0) {
				throw pluginNotificationQuotaError(sourcePluginId);
			}

			const id = await notificationsRepository.create({
				userId: notification.userId,
				profileId: notification.profileId ?? null,
				type: notification.type,
				title: notification.title,
				message: notification.message ?? null,
				data: notification.data ?? {},
				link: notification.link ?? null,
				sourcePluginId,
			});

			this.invalidateFor(notification.userId, notification.profileId ?? undefined);
			const event: NotificationEvent = {
				id,
				userId: notification.userId,
				profileId: notification.profileId,
				type: notification.type,
				title: notification.title,
				message: notification.message ?? null,
				data: notification.data ?? {},
				link: notification.link ?? null,
				sourcePluginId,
			};

			await this.publishWithPolicy(event, sourcePluginId);

			return id;
		});
	}

	/** Applies the opt-out, digest-window and quiet-hours policy before any live delivery. */
	private async publishWithPolicy(event: NotificationEvent, sourcePluginId?: string | null): Promise<void> {
		const muted = await this.mutedTypesFor(event.profileId);
		const decision = decideDeliveryAction({
			type: event.type,
			sourcePluginId,
			mutedTypes: muted,
			settings: readNotificationDeliverySettings(),
			now: new Date(),
		});
		if (decision.action === "drop") return;
		if (decision.action === "deliver") {
			this.deliverNow(event, muted);

			return;
		}

		this.enqueueDelayed(event, sourcePluginId, decision);
	}

	private enqueueDelayed(event: NotificationEvent, sourcePluginId: string | null | undefined, decision: DeliveryDecision): void {
		const item: BufferedNotification = {
			id: event.id,
			userId: event.userId,
			...(event.profileId === undefined ? {} : { profileId: event.profileId }),
			category: categoryForNotification(event.type, sourcePluginId),
			type: event.type,
			title: event.title,
			message: event.message,
			link: event.link,
			data: event.data,
			...(sourcePluginId === undefined ? {} : { sourcePluginId }),
			itemKey: event.id,
			label: event.title,
		};
		this.deliveryBuffer.enqueue(item, decision, new Date());
	}

	/**
	 * Immediate delivery: plugins, external channels and the realtime socket all see the same event. Push follows the
	 * realtime rule: a type the profile muted reaches neither.
	 */
	private deliverNow(event: NotificationEvent, mutedTypes: readonly string[]): void {
		this.emitNotificationCreated(event);
		this.sendRealtimeCreated(event, toRealtimePayload(event), mutedTypes);
		if (!mutedTypes.includes(event.type)) dispatchPushCatching(event);
	}

	/** Creates the coalesced digest row and publishes it without re-entering the policy. */
	private async publishDigest(digest: DigestNotification): Promise<void> {
		const id = await notificationsRepository.create({
			userId: digest.userId,
			profileId: digest.profileId ?? null,
			type: digest.type,
			title: digest.title,
			message: null,
			data: digest.data,
			link: digest.link,
			sourcePluginId: null,
		});
		this.invalidateFor(digest.userId, digest.profileId);

		const event: NotificationEvent = {
			id,
			userId: digest.userId,
			profileId: digest.profileId,
			type: digest.type,
			title: digest.title,
			message: null,
			link: digest.link,
			data: digest.data,
			sourcePluginId: null,
		};
		this.deliverNow(event, await this.mutedTypesFor(digest.profileId));
	}

	/** A quiet-hours item kept for later is delivered as its original notification. */
	private async deliverQueuedItem(item: BufferedNotification): Promise<void> {
		const event: NotificationEvent = {
			id: item.id,
			userId: item.userId,
			profileId: item.profileId,
			type: item.type,
			title: item.title,
			message: item.message,
			link: item.link,
			data: item.data,
			sourcePluginId: item.sourcePluginId,
		};
		this.deliverNow(event, await this.mutedTypesFor(item.profileId));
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
		this.sendProfileRealtimeCreated(recipient.profileId, recipient.type, payload, mutedTypes);
	}

	/** Sends the live event to a profile, unless the profile muted that type. */
	private sendProfileRealtimeCreated(
		profileId: string,
		type: string,
		payload: RealtimePayload<"notification:created">,
		mutedTypes: readonly string[],
	): void {
		if (mutedTypes.includes(type)) return;

		realtimeService.sendToProfile(profileId, "notification:created", payload);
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

		const preferences = await profilePreferencesRepository.getEffective({ profileId });

		return parseMutedNotificationTypes(preferences.mutedNotificationTypes);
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
			const result = await notificationsRepository.findPageForRecipient({
				userId,
				profileId,
				unreadOnly: query.unreadOnly ?? false,
				type: query.type,
				excludedTypes: await this.mutedTypesFor(profileId),
				limit: pagination.limit,
				offset: pagination.offset,
			});

			return createPageResponse({ total: result.total, pagination, data: result.data });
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
		params: { ids?: string[]; all?: boolean; read?: boolean; type?: string },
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
		unreadCountCache.delete(unreadCountKey(userId, profileId));
		// Account-scoped notifications also have a cached GET /notifications body; a
		// profile-scoped invalidation cannot reach it (its key carries no profile).
		if (profileId) invalidateProfileResponseBodies(profileId);
		else invalidateResponseBodies();
	}

	/** One invalidation per fan-out event: account bodies in one flush, profile bodies by indexed profile. */
	private invalidateForBatch(recipients: readonly FanoutRecipient[]): void {
		const profiles = new Set<string>();
		let accountScoped = false;
		for (const recipient of recipients) {
			unreadCountCache.delete(unreadCountKey(recipient.userId, recipient.profileId));
			if (recipient.profileId) profiles.add(recipient.profileId);
			else accountScoped = true;
		}

		if (accountScoped) {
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

			if (outcome.status === "single") {
				const episode = input.episodes[0];
				if (!episode) return;
				await this.createForRecipients(recipients, {
					type: "new_episode",
					title: "notification.new_episode",
					link: `/details/${input.metadataId}`,
					data: {
						metadataId: input.metadataId,
						seasonNumber: episode.seasonNumber,
						episodeNumber: episode.episodeNumber,
						showTitle: input.showTitle,
						episodeTitle: episode.episodeTitle ?? null,
					},
				});

				return;
			}

			await this.createForRecipients(recipients, {
				type: "new_episode_digest",
				title: "notification.new_episode_digest",
				link: `/details/${input.metadataId}`,
				data: {
					code: "notification.new_episode_digest",
					metadataId: input.metadataId,
					showTitle: input.showTitle,
					count: outcome.count,
					counts: outcome.counts,
					sample: outcome.sample,
				},
			});
		});
	}

	/** Stores one notification per recipient and emits exactly the same live events for singles and digests. */
	private async createForRecipients(
		recipients: Array<{ userId: string; profileId: string }>,
		notification: { type: string; title: string; link: string; data: Record<string, unknown> },
	): Promise<void> {
		await createForRecipientsFanout(
			{
				mutedTypesFor: (profileId) => this.mutedTypesFor(profileId),
				deliverNow: (event, mutedTypes) => this.deliverNow(event, mutedTypes),
				enqueueDelayed: (event, sourcePluginId, decision) => this.enqueueDelayed(event, sourcePluginId, decision),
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
		pluginEventBus.publish("notification.created", {
			notificationId: notification.id,
			userId: notification.userId,
			profileId: notification.profileId,
			type: notification.type,
			title: notification.title,
			message: notification.message,
			link: notification.link,
			data: notification.data,
			...(notification.sourcePluginId === undefined ? {} : { sourcePluginId: notification.sourcePluginId }),
		});

		// External channels are best-effort: delivery runs detached so a slow
		// webhook never delays the API response (registry contains per-channel
		// error isolation).
		const { id, userId, profileId, type, title, message, link, data } = notification;
		detach(dispatchNotificationToChannels({ id, userId, profileId, type, title, message, link, data }));
		dispatchWebhookCatching(notification);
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
				pluginNotificationSlots: (pluginId) => this.pluginNotificationSlots(pluginId),
				deliverNow: (event, mutedTypes) => this.deliverNow(event, mutedTypes),
				enqueueDelayed: (event, sourcePluginId, decision) => this.enqueueDelayed(event, sourcePluginId, decision),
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
