import type { PlaybackDecision } from "@reelvault/sdk/common";

import { pluginEventBus } from "@/system/extensions/plugin.events";

export interface PlaybackSessionStartedEvent {
	sessionId: string;
	userId?: string | undefined;
	profileId: string;
	mediaFileId: string;
	mode: PlaybackDecision["mode"];
	videoCodec: string | null;
	audioCodec: string | null;
	videoBitrateKbps: number | null;
	audioStreamIndex: number | null;
	startedAt: string;
}

type SessionEventBus = Pick<typeof pluginEventBus, "publish" | "hasSubscribers">;

/** Whether any plugin subscribes to `playback.lifecycle.started`; callers gate payload building on this. */
export function hasSessionStartedSubscribers(bus: Pick<typeof pluginEventBus, "hasSubscribers"> = pluginEventBus): boolean {
	return bus.hasSubscribers("playback.lifecycle.started");
}

/** Publishes `playback.lifecycle.started` onto the plugin event bus; the bus is injectable for tests. */
export function publishSessionStarted(event: PlaybackSessionStartedEvent, bus: SessionEventBus = pluginEventBus): void {
	if (bus.hasSubscribers("playback.lifecycle.started")) bus.publish("playback.lifecycle.started", event);
}
