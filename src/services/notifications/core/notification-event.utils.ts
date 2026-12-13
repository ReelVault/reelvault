import type { RealtimePayload } from "@reelvault/sdk/common";
import type { PluginEventInput } from "@reelvault/sdk/plugin";
import type { CoalesceOutcome } from "@/services/notifications/coalescer/notification-coalescer.types";
import type { BufferedNotification } from "@/services/notifications/delivery/notification-delivery.buffer";

/** Stable, human-readable digest sample entry, e.g. `S01E02`. */
export function episodeLabel(season: number, episode: number): string {
	return `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
}

export interface NewEpisodeRef {
	seasonNumber: number;
	episodeNumber: number;
	episodeTitle?: string | undefined;
}

/** The notification for one coalesced new-episodes outcome: a single event, or one digest for many episodes. */
export function newEpisodeNotification(
	input: { metadataId: string; showTitle: string; episodes: readonly NewEpisodeRef[] },
	outcome: Exclude<CoalesceOutcome, { status: "suppressed" }>,
): { type: string; title: string; link: string; data: Record<string, unknown> } | undefined {
	if (outcome.status === "single") {
		const episode = input.episodes[0];
		if (!episode) return undefined;

		return {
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
		};
	}

	return {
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
	};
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

/** A buffered quiet-hours item as its original notification event. */
export function toNotificationEvent(item: BufferedNotification): NotificationEvent {
	return {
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
}

/** Realtime clients get the notification without the plugin attribution or the full data blob. */
export function toRealtimePayload(event: NotificationEvent): RealtimePayload<"notification:created"> {
	const { id, userId, profileId, type, title, message, link } = event;

	return { id, userId, profileId, type, title, message, link };
}

/** The plugin-bus payload for a created notification; callers build it only for a subscribed bus. */
export function toPluginNotificationCreatedPayload(event: NotificationEvent): PluginEventInput<"notification.created"> {
	return {
		notificationId: event.id,
		userId: event.userId,
		profileId: event.profileId,
		type: event.type,
		title: event.title,
		message: event.message,
		link: event.link,
		data: event.data,
		...(event.sourcePluginId === undefined ? {} : { sourcePluginId: event.sourcePluginId }),
	};
}
