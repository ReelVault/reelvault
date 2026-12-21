import { describe, expect, test } from "bun:test";

import { hasSessionStartedSubscribers, publishSessionStarted } from "./session-events.publisher";

describe("session lifecycle publisher", () => {
	test("publishes the playback.lifecycle.started event", () => {
		const published: Array<{ event: string; payload: unknown }> = [];

		const event = {
			sessionId: "session-1",
			userId: "user-1",
			profileId: "profile-1",
			mediaFileId: "file-1",
			mode: "direct-stream" as const,
			videoCodec: "h264",
			audioCodec: "aac",
			videoBitrateKbps: 8000,
			audioStreamIndex: 1,
			startedAt: "2026-09-10T00:00:00.000Z",
		};
		publishSessionStarted(event, {
			hasSubscribers: () => true,
			publish: (eventName, payload) => {
				published.push({ event: eventName, payload });
			},
		});

		expect(published.map((item) => item.event)).toEqual(["playback.lifecycle.started"]);
		expect(published[0]?.payload).toMatchObject({ sessionId: "session-1", mediaFileId: "file-1", videoBitrateKbps: 8000 });
	});

	test("publishes nothing to a bus without lifecycle started subscribers", () => {
		const published: Array<{ event: string; payload: unknown }> = [];

		publishSessionStarted(
			{
				sessionId: "session-1",
				profileId: "profile-1",
				mediaFileId: "file-1",
				mode: "direct-stream",
				videoCodec: "h264",
				audioCodec: "aac",
				videoBitrateKbps: 8000,
				audioStreamIndex: 1,
				startedAt: "2026-09-10T00:00:00.000Z",
			},
			{
				hasSubscribers: () => false,
				publish: (eventName, payload) => {
					published.push({ event: eventName, payload });
				},
			},
		);

		expect(published).toEqual([]);
	});

	test("reports lifecycle started subscribers for the lifecycle started event", () => {
		const queried: string[] = [];

		expect(
			hasSessionStartedSubscribers({
				hasSubscribers: (eventName) => {
					queried.push(eventName);

					return eventName === "playback.lifecycle.started";
				},
			}),
		).toBeTrue();
		expect(hasSessionStartedSubscribers({ hasSubscribers: () => false })).toBeFalse();
		expect(queried).toEqual(["playback.lifecycle.started"]);
	});
});
