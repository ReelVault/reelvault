import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SessionLifecycleState } from "@reelvault/sdk/common";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { HeartbeatService } from "./heartbeat.service";

const order: string[] = [];

function createService(
	options: {
		progressWriteFails?: boolean;
		sessionState?: { state: SessionLifecycleState; generation: number };
		transition?: "paused" | "resumed";
	} = {},
) {
	const calls = {
		keptAlive: [] as string[],
		progressUpdates: [] as Array<{ fileId: string; progress: unknown; profileId: string | undefined }>,
		sessionEvents: [] as Array<{ sessionId: string; event: string; payload: unknown }>,
		positions: [] as Array<{ sessionId: string; position: number | undefined; paused: boolean | null }>,
	};
	const service = new HeartbeatService({
		requireSession: () => ({ mediaFileId: "file-1", profileId: "profile-1" }),
		keepAlive: (sessionId) => {
			calls.keptAlive.push(sessionId);
		},
		getSessionState: () => options.sessionState ?? { state: "active", generation: 1 },
		updatePlaybackProgress: (fileId, progress, profileId) => {
			if (options.progressWriteFails) return Promise.reject(new Error("progress write failed"));

			calls.progressUpdates.push({ fileId, progress, profileId });
			order.push("progress");

			return Promise.resolve({ success: true });
		},
		sendSessionEvent: (sessionId, event, payload) => {
			calls.sessionEvents.push({ sessionId, event, payload });
		},
		recordPosition: (sessionId, position, paused) => {
			calls.positions.push({ sessionId, position, paused });

			return options.transition;
		},
		publishTransition: (event, payload) => {
			if (event === "playback.paused") pluginEventBus.publish("playback.paused", payload);
			else pluginEventBus.publish("playback.resumed", payload);
		},
	});

	return { service, calls };
}

describe("heartbeat service", () => {
	test("keeps the session alive and returns an ok heartbeat with the session state", async () => {
		const { service, calls } = createService({ sessionState: { state: "active", generation: 3 } });

		const result = await service.execute("s1");

		expect(result.status).toBe("ok");
		expect(result.sessionId).toBe("s1");
		expect(result.state).toBe("active");
		expect(result.generation).toBe(3);
		expect(Number.isNaN(Date.parse(result.timestamp))).toBeFalse();
		expect(calls.keptAlive).toEqual(["s1"]);
		expect(calls.progressUpdates).toEqual([]);
	});

	test("reports a creating session while the first process is still starting", async () => {
		const { service } = createService({ sessionState: { state: "creating", generation: 0 } });

		const result = await service.execute("s1");

		expect(result.state).toBe("creating");
		expect(result.generation).toBe(0);
	});

	test("writes progress only for a positive finite position", async () => {
		const { service, calls } = createService();

		await service.execute("s1", { position: 120, audioStreamIndex: 1 });
		await service.execute("s1", { position: 0 });
		await service.execute("s1", { position: null });
		await service.execute("s1", { position: Number.NaN });

		expect(calls.progressUpdates).toEqual([{ fileId: "file-1", progress: { position: 120, audioStreamIndex: 1 }, profileId: "profile-1" }]);
	});

	test("a zero-position heartbeat keeps the session alive without overwriting saved progress", async () => {
		const { service, calls } = createService({ sessionState: { state: "active", generation: 2 } });

		const result = await service.execute("s1", { position: 0 });

		expect(result).toMatchObject({ status: "ok", sessionId: "s1", state: "active", generation: 2 });
		expect(calls.keptAlive).toEqual(["s1"]);
		expect(calls.progressUpdates).toEqual([]);
	});

	test("a failed progress write does not break the heartbeat", async () => {
		const { service } = createService({ progressWriteFails: true });

		const result = await service.execute("s1", { position: 10 });

		expect(result.status).toBe("ok");
	});

	test("emits playback:session:progress event when position or isPaused is provided", async () => {
		const { service, calls } = createService();

		await service.execute("s1", { position: 45, duration: 120, isPaused: false });

		expect(calls.sessionEvents).toEqual([
			{
				sessionId: "s1",
				event: "playback:session:progress",
				payload: { sessionId: "s1", position: 45, duration: 120, isPaused: false },
			},
		]);
	});
});

describe("playback pause and resume events", () => {
	const unsubscribers: Array<() => void> = [];
	const received: Array<{ event: string; payload: unknown }> = [];

	beforeEach(() => {
		order.length = 0;
		received.length = 0;
		unsubscribers.push(
			pluginEventBus.on("test", "playback.paused", (payload) => {
				received.push({ event: "playback.paused", payload });
				order.push("event");
			}),
			pluginEventBus.on("test", "playback.resumed", (payload) => {
				received.push({ event: "playback.resumed", payload });
				order.push("event");
			}),
		);
	});

	afterEach(() => {
		for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
	});

	test("publishes playback.paused with the ids and position after the progress write", async () => {
		const { service, calls } = createService({ transition: "paused" });

		await service.execute("s-pause", { position: 42, isPaused: true }, "user-9");

		expect(received).toEqual([
			{
				event: "playback.paused",
				payload: expect.objectContaining({
					sessionId: "s-pause",
					mediaFileId: "file-1",
					profileId: "profile-1",
					userId: "user-9",
					position: 42,
					payloadVersion: 1,
				}),
			},
		]);
		expect(order).toEqual(["progress", "event"]);
		expect(calls.positions).toEqual([{ sessionId: "s-pause", position: 42, paused: true }]);
	});

	test("publishes playback.resumed with an isAutomated flag when the command carries one", async () => {
		const { service } = createService({ transition: "resumed" });

		await service.execute("s-resume", { position: 77, isPaused: false, isAutomated: true });

		expect(received).toEqual([
			{
				event: "playback.resumed",
				payload: expect.objectContaining({
					sessionId: "s-resume",
					mediaFileId: "file-1",
					profileId: "profile-1",
					position: 77,
					isAutomated: true,
				}),
			},
		]);
	});

	test("does not publish a transition when the pause state did not change", async () => {
		const { service } = createService();

		await service.execute("s-steady", { position: 10, isPaused: false });

		expect(received).toEqual([]);
	});

	test("does not publish a transition when the progress write failed", async () => {
		const { service } = createService({ transition: "paused", progressWriteFails: true });

		await service.execute("s-failed", { position: 10, isPaused: true });

		expect(received).toEqual([]);
	});
});
