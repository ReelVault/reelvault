import { describe, expect, test } from "bun:test";

import { PlaybackProgressPublisher, type PlaybackProgressUpdateEvent } from "./playback-progress.publisher";

function createDependencies(subscribedEvents: readonly string[] = ["playback.progress.updated", "playback.lifecycle.progress"]) {
	const pluginEvents: Array<{ event: string; payload: unknown }> = [];
	const realtimeMessages: Array<{ profileId: string; event: string; payload: unknown }> = [];

	return {
		pluginEvents,
		realtimeMessages,
		dependencies: {
			pluginEventBus: {
				hasSubscribers: (event: string) => subscribedEvents.includes(event),
				publish: (event: string, payload: unknown) => {
					pluginEvents.push({ event, payload });
				},
			},
			realtimeService: {
				sendToProfile: (profileId: string, event: string, payload: unknown) => {
					realtimeMessages.push({ profileId, event, payload });
				},
			},
		},
	};
}

const baseEvent: PlaybackProgressUpdateEvent = {
	profileId: "profile-1",
	mediaFileId: "file-1",
	position: 540,
	duration: 600,
	completed: true,
	audioStreamIndex: 1,
	subtitleId: "sub-7",
};

describe("playback progress publisher", () => {
	test("publishes plugin, lifecycle and realtime events for one update", () => {
		const { pluginEvents, realtimeMessages, dependencies } = createDependencies();
		const publisher = new PlaybackProgressPublisher(dependencies);

		publisher.publishUpdate(baseEvent);

		expect(pluginEvents).toHaveLength(2);
		expect(pluginEvents[0]).toMatchObject({
			event: "playback.progress.updated",
			payload: {
				profileId: "profile-1",
				mediaFileId: "file-1",
				position: 540,
				duration: 600,
				completed: true,
				audioStreamIndex: 1,
				subtitleId: "sub-7",
			},
		});
		expect(pluginEvents[1]?.event).toBe("playback.lifecycle.progress");
		expect(pluginEvents[1]?.payload).toMatchObject({ progressPercent: 90 });
		const lifecyclePayload = pluginEvents[1]?.payload as { updatedAt: string } | undefined;
		expect(Number.isNaN(Date.parse(lifecyclePayload?.updatedAt ?? ""))).toBeFalse();

		expect(realtimeMessages).toEqual([
			{
				profileId: "profile-1",
				event: "playback:progress:updated",
				payload: {
					mediaFileId: "file-1",
					position: 540,
					duration: 600,
					completed: true,
					audioStreamIndex: 1,
					subtitleId: "sub-7",
				},
			},
		]);
	});

	test("sends no plugin events when no plugin subscribes while realtime still updates", () => {
		const { pluginEvents, realtimeMessages, dependencies } = createDependencies([]);
		const publisher = new PlaybackProgressPublisher(dependencies);

		publisher.publishUpdate(baseEvent);

		expect(pluginEvents).toEqual([]);
		expect(realtimeMessages).toEqual([
			{
				profileId: "profile-1",
				event: "playback:progress:updated",
				payload: {
					mediaFileId: "file-1",
					position: 540,
					duration: 600,
					completed: true,
					audioStreamIndex: 1,
					subtitleId: "sub-7",
				},
			},
		]);
	});

	test("publishes only the updated event when only progress subscribers exist", () => {
		const { pluginEvents, dependencies } = createDependencies(["playback.progress.updated"]);
		const publisher = new PlaybackProgressPublisher(dependencies);

		publisher.publishUpdate(baseEvent);

		expect(pluginEvents).toEqual([
			{
				event: "playback.progress.updated",
				payload: {
					profileId: "profile-1",
					mediaFileId: "file-1",
					position: 540,
					duration: 600,
					completed: true,
					audioStreamIndex: 1,
					subtitleId: "sub-7",
				},
			},
		]);
	});

	test("publishes only the lifecycle event when only lifecycle subscribers exist", () => {
		const { pluginEvents, dependencies } = createDependencies(["playback.lifecycle.progress"]);
		const publisher = new PlaybackProgressPublisher(dependencies);

		publisher.publishUpdate(baseEvent);

		expect(pluginEvents).toHaveLength(1);
		expect(pluginEvents[0]?.event).toBe("playback.lifecycle.progress");
		const { updatedAt, ...payload } = (pluginEvents[0]?.payload ?? {}) as { updatedAt: string } & Record<string, unknown>;
		expect(payload).toEqual({
			profileId: "profile-1",
			mediaFileId: "file-1",
			position: 540,
			duration: 600,
			progressPercent: 90,
			audioStreamIndex: 1,
			subtitleId: "sub-7",
		});
		expect(Number.isNaN(Date.parse(updatedAt))).toBeFalse();
	});

	test("computes progressPercent as 0 when duration is 0", () => {
		const { pluginEvents, dependencies } = createDependencies();
		const publisher = new PlaybackProgressPublisher(dependencies);

		publisher.publishUpdate({ ...baseEvent, position: 30, duration: 0 });

		expect(pluginEvents[1]?.payload).toMatchObject({ progressPercent: 0 });
	});
});
