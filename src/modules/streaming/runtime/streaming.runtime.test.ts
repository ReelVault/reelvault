import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { realtimeService } from "@/modules/realtime/realtime.service";
import { ProcessManager } from "@/modules/streaming/ffmpeg/process.manager";
import { pluginEventBus } from "@/system/extensions/plugin.events";

import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { createMockPlaybackDecision } from "../../../../tests/helpers/streaming.helper";
import { streamingManager } from "./streaming.manager";
import { registerStreamingLifecycle } from "./streaming.runtime";

const decision = createMockPlaybackDecision({ mode: "direct-stream", videoTranscode: false, audioTranscode: false, reason: "test" });

const noOp = (): void => {
	// intentionally empty
};
const noOpAsync = (): Promise<void> => Promise.resolve();

function recordingSocket() {
	const messages: string[] = [];
	const socket = {
		send: (message: string) => {
			messages.push(message);

			return 1;
		},
		close: () => undefined,
	};

	return { socket, messages };
}

function frameTypes(messages: string[]): string[] {
	return messages.map((message) => JSON.parse(message).type);
}

function frameData(messages: string[]): unknown[] {
	return messages.map((message) => JSON.parse(message).data);
}

const sessionIds: string[] = [];
const connectionIds: string[] = [];
let activeStubs: MethodStub[] = [];

beforeAll(() => {
	registerStreamingLifecycle();
});

beforeEach(() => {
	// The attach stub marks the session as started, as a real process attach does.
	activeStubs = [
		stubMethod(ProcessManager.prototype, "startSession", (input: { session: { generation: number } }) => {
			input.session.generation = 1;

			return Promise.resolve();
		}),
	];
});

afterEach(async () => {
	for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
	for (const connectionId of connectionIds.splice(0)) realtimeService.unregister(connectionId);
	await Promise.all(sessionIds.splice(0).map((sessionId) => streamingManager.discardSession(sessionId)));
});

afterAll(() => {
	streamingManager.configureLifecycleCallbacks({
		cancelOperation: noOpAsync,
		onSessionStarted: noOp,
		onSessionEnded: noOp,
	});
});

function connectClient(connectionId: string, userId: string, profileId: string, isAdmin?: boolean) {
	const client = recordingSocket();
	connectionIds.push(connectionId);
	realtimeService.register({ connectionId, userId, profileId, isAdmin, socket: client.socket });

	return client;
}

async function startSession(sessionId: string): Promise<void> {
	sessionIds.push(sessionId);
	streamingManager.registerSession(sessionId, {
		mediaFileId: "media-file-1",
		profileId: "profile-owner",
		decision,
		inputPath: "/media/a.mkv",
	});

	await streamingManager.startSession({ sessionId, inputPath: "/media/a.mkv", decision });
}

describe("playback session admin mirror", () => {
	test("an administrator receives the session start frame while a viewer does not", async () => {
		const owner = connectClient("conn-owner", "user-owner", "profile-owner");
		const admin = connectClient("conn-admin", "user-admin", "profile-admin", true);
		const viewer = connectClient("conn-viewer", "user-viewer", "profile-viewer");

		await startSession("session-mirror-started");

		const payload = [{ sessionId: "session-mirror-started", mediaFileId: "media-file-1" }];
		expect(frameTypes(owner.messages)).toEqual(["playback:session:started"]);
		expect(frameData(owner.messages)).toEqual(payload);
		expect(frameTypes(admin.messages)).toEqual(["playback:session:started"]);
		expect(frameData(admin.messages)).toEqual(payload);
		expect(viewer.messages).toEqual([]);
	});

	test("an administrator receives the session end frame while a viewer does not", async () => {
		const owner = connectClient("conn-owner-end", "user-owner", "profile-owner");
		const admin = connectClient("conn-admin-end", "user-admin", "profile-admin", true);
		const viewer = connectClient("conn-viewer-end", "user-viewer", "profile-viewer");

		await startSession("session-mirror-ended");
		owner.messages.length = 0;
		admin.messages.length = 0;
		viewer.messages.length = 0;

		expect(await streamingManager.releaseSession("session-mirror-ended", "client-release")).toBe("released");

		const payload = [{ sessionId: "session-mirror-ended", mediaFileId: "media-file-1", reason: "client-release" }];
		expect(frameTypes(owner.messages)).toEqual(["playback:session:ended"]);
		expect(frameData(owner.messages)).toEqual(payload);
		expect(frameTypes(admin.messages)).toEqual(["playback:session:ended"]);
		expect(frameData(admin.messages)).toEqual(payload);
		expect(viewer.messages).toEqual([]);
	});

	test("publishes the lifecycle stopped event when a plugin subscribes to it", async () => {
		const published: Array<{ event: string; payload: unknown }> = [];
		activeStubs.push(
			stubMethod(pluginEventBus, "hasSubscribers", () => true),
			stubMethod(pluginEventBus, "publish", (event: string, payload: unknown) => {
				published.push({ event, payload });
			}),
		);

		await startSession("session-stopped-subscribed");

		expect(await streamingManager.releaseSession("session-stopped-subscribed", "client-release")).toBe("released");
		expect(published.map((item) => item.event)).toEqual([
			"playback.session.started",
			"playback.session.ended",
			"playback.lifecycle.stopped",
		]);
		const { stoppedAt, ...stoppedPayload } = (published[2]?.payload ?? {}) as { stoppedAt: string } & Record<string, unknown>;
		expect(stoppedPayload).toEqual({ sessionId: "session-stopped-subscribed", mediaFileId: "media-file-1", reason: "client-release" });
		expect(Number.isNaN(Date.parse(stoppedAt))).toBeFalse();
	});

	test("withholds the lifecycle stopped event from the bus when no plugin subscribes to it", async () => {
		const published: Array<{ event: string; payload: unknown }> = [];
		activeStubs.push(
			stubMethod(pluginEventBus, "hasSubscribers", (event: string) => event !== "playback.lifecycle.stopped"),
			stubMethod(pluginEventBus, "publish", (event: string, payload: unknown) => {
				published.push({ event, payload });
			}),
		);
		const owner = connectClient("conn-owner-stopped", "user-owner-stopped", "profile-owner");

		await startSession("session-stopped-unsubscribed");
		owner.messages.length = 0;

		expect(await streamingManager.releaseSession("session-stopped-unsubscribed", "client-release")).toBe("released");
		expect(published.map((item) => item.event)).toEqual(["playback.session.started", "playback.session.ended"]);
		expect(frameTypes(owner.messages)).toEqual(["playback:session:ended"]);
		expect(frameData(owner.messages)).toEqual([
			{ sessionId: "session-stopped-unsubscribed", mediaFileId: "media-file-1", reason: "client-release" },
		]);
	});
});
