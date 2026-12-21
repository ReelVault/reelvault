import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { usersRepository } from "@/repositories/users/users.repository";

import { type MethodStub, stubMethod } from "../../../tests/helpers/method-stub.helper";
import { legacyByteLength } from "./realtime-legacy.utils";
import { CLIENT_STALE_TIMEOUT_MS, RESYNC_BUFFER_MAX_BYTES } from "./realtime.constants";
import { RealtimeService } from "./realtime.service";

/**
 * A socket that records what the server wrote and closed. `sendResult` scripts the
 * return value of each `send`: 0 means Bun dropped the message, -1 is
 * backpressure (the message is queued), anything positive is bytes written.
 */
function recordingSocket(sendResult: () => number | undefined = () => 1) {
	const messages: string[] = [];
	const closes: Array<{ code: number | undefined; reason: string | undefined }> = [];
	const socket = {
		send: (message: string) => {
			const result = sendResult();
			if (result !== 0) messages.push(message);

			return result;
		},
		close: (code?: number, reason?: string) => {
			closes.push({ code, reason });
		},
	};

	return { socket, messages, closes };
}

function messageTypes(messages: string[]): string[] {
	return messages.map((message) => JSON.parse(message).type);
}

/** Rebuilds the wire pieces from a delivered compact/legacy frame pair. */
function wireFromFrames(compactFrame: string, legacyFrame: string) {
	const marker = '"data":';

	return {
		compact: compactFrame,
		dataStart: compactFrame.indexOf(marker) + marker.length,
		dataEnd: compactFrame.length - 1,
		timestamp: (JSON.parse(compactFrame) as { timestamp: string }).timestamp,
		compactBytes: Buffer.byteLength(compactFrame, "utf8"),
		legacyBytes: Buffer.byteLength(legacyFrame, "utf8"),
	};
}

const FIXED_NOW = 1_700_000_000_000;
const FIXED_TIMESTAMP = "2023-11-14T22:13:20.000Z";
const FIXED_TIMESTAMP_PLUS_1_MS = "2023-11-14T22:13:20.001Z";
const FIXED_TIMESTAMP_PLUS_1_S = "2023-11-14T22:13:21.000Z";
const ROOM_PLAY = '{"roomId":"watch-1","type":"play","data":{"position":12}}';
const ROOM_CHAT = '{"roomId":"watch-1","type":"chat","data":{"text":"hi"}}';

let service: RealtimeService;
const activeStubs: MethodStub[] = [];

beforeEach(() => {
	service = new RealtimeService();
});

afterEach(() => {
	for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
	service.shutdown();
});

describe("RealtimeService delivery", () => {
	test("skips the heartbeat clock read while no client is connected", () => {
		const originalNow = Date.now;
		let clockReads = 0;
		Date.now = () => {
			clockReads++;

			return FIXED_NOW;
		};

		try {
			service.runStaleSweep();
			expect(clockReads).toBe(0);

			const client = recordingSocket();
			service.register({
				connectionId: "conn-sweep",
				userId: "user-1",
				profileId: "profile-1",
				sessionId: "session-1",
				socket: client.socket,
			});
			const beforeSweep = clockReads;
			service.runStaleSweep();
			// One read builds the heartbeat; no per-socket clock read.
			expect(clockReads - beforeSweep).toBe(1);
			expect(messageTypes(client.messages)).toEqual(["ping"]);
		} finally {
			Date.now = originalNow;
		}
	});

	test("delivers user, profile and broadcast messages only to the connections they target", () => {
		const user1 = recordingSocket();
		const user2 = recordingSocket();
		service.register({ connectionId: "conn-1", userId: "user-1", profileId: "profile-1", sessionId: "session-1", socket: user1.socket });
		service.register({ connectionId: "conn-2", userId: "user-2", profileId: "profile-2", sessionId: "session-2", socket: user2.socket });

		service.sendToUser("user-1", "library:scan:completed", { libraryId: "lib-1" });
		service.sendToProfile("profile-2", "notification:created", { id: "notif-1" });
		service.broadcast("plugin:enabled", {});

		expect(messageTypes(user1.messages)).toEqual(["library:scan:completed", "plugin:enabled"]);
		expect(messageTypes(user2.messages)).toEqual(["notification:created", "plugin:enabled"]);
		expect(service.getStats().totalMessagesSent).toBe(4);
	});

	test("an unregistered connection receives nothing", () => {
		const conn = recordingSocket();
		service.register({ connectionId: "conn-1", userId: "user-1", socket: conn.socket });

		service.unregister("conn-1");
		service.broadcast("plugin:enabled", {});

		expect(conn.messages).toEqual([]);
		expect(service.getConnectedCount()).toBe(0);
	});
});

describe("RealtimeService shutdown", () => {
	test("shutdown closes every live connection and leaves none registered", () => {
		const first = recordingSocket();
		const second = recordingSocket();
		service.register({ connectionId: "conn-1", userId: "user-1", socket: first.socket });
		service.register({ connectionId: "conn-2", userId: "user-2", socket: second.socket });

		service.shutdown();

		expect(first.closes).toEqual([{ code: 1001, reason: "Server shutdown" }]);
		expect(second.closes).toEqual([{ code: 1001, reason: "Server shutdown" }]);
		expect(service.getConnectedCount()).toBe(0);
	});

	test("a connection registered after shutdown is refused before it is tracked", () => {
		const late = recordingSocket();
		service.shutdown();

		service.register({ connectionId: "conn-late", userId: "user-1", socket: late.socket });

		expect(late.closes).toEqual([{ code: 1001, reason: "Server shutdown" }]);
		expect(late.messages).toEqual([]);
		expect(service.getConnectedCount()).toBe(0);
	});
});

describe("RealtimeService presence", () => {
	test("isUserOnline reflects live connections and drops with the last socket", () => {
		const first = recordingSocket();
		const second = recordingSocket();
		expect(service.isUserOnline("user-online")).toBe(false);

		service.register({ connectionId: "conn-online-1", userId: "user-online", socket: first.socket });
		service.register({ connectionId: "conn-online-2", userId: "user-online", socket: second.socket });
		expect(service.isUserOnline("user-online")).toBe(true);

		service.unregister("conn-online-1");
		expect(service.isUserOnline("user-online")).toBe(true);
		service.unregister("conn-online-2");
		expect(service.isUserOnline("user-online")).toBe(false);
	});
});

describe("RealtimeService delivery sockets", () => {
	test("delivers to a socket whose readyState is open", () => {
		const open = recordingSocket();
		Object.assign(open.socket, { readyState: 1 });
		service.register({ connectionId: "conn-open", userId: "user-open", socket: open.socket });

		service.broadcast("plugin:enabled", {});

		expect(messageTypes(open.messages)).toEqual(["plugin:enabled"]);
		expect(service.getConnectedCount()).toBe(1);
	});

	test("broadcastToAdmins reaches only admin connections", () => {
		const admin = recordingSocket();
		const viewer = recordingSocket();
		service.register({ connectionId: "conn-admin", userId: "user-admin", isAdmin: true, socket: admin.socket });
		service.register({ connectionId: "conn-viewer", userId: "user-viewer", socket: viewer.socket });

		service.broadcastToAdmins("worker:progress", { jobId: "job-1", workerId: "library-scan", percent: 42 });

		expect(messageTypes(admin.messages)).toEqual(["worker:progress"]);
		expect(viewer.messages).toEqual([]);
	});

	test("serves connections after a closed socket in a global broadcast and removes the closed socket", () => {
		service = new RealtimeService(() => FIXED_NOW);
		const first = recordingSocket();
		const closed = recordingSocket();
		Object.assign(closed.socket, { readyState: 2 });
		const last = recordingSocket();
		service.register({ connectionId: "conn-first", userId: "user-1", socket: first.socket });
		service.register({ connectionId: "conn-closed", userId: "user-2", socket: closed.socket });
		service.register({ connectionId: "conn-last", userId: "user-3", socket: last.socket });

		service.broadcast("plugin:enabled", {});
		service.broadcast("plugin:enabled", {});

		const firstEnabled = {
			version: 1,
			type: "plugin:enabled",
			seq: 1,
			timestamp: FIXED_TIMESTAMP,
			data: {},
			payload: {},
			occurredAt: FIXED_TIMESTAMP,
		};
		const secondEnabled = {
			version: 1,
			type: "plugin:enabled",
			seq: 2,
			timestamp: FIXED_TIMESTAMP,
			data: {},
			payload: {},
			occurredAt: FIXED_TIMESTAMP,
		};
		expect(first.messages.map((message) => JSON.parse(message))).toEqual([firstEnabled, secondEnabled]);
		expect(last.messages.map((message) => JSON.parse(message))).toEqual([firstEnabled, secondEnabled]);
		expect(closed.messages).toEqual([]);
		expect(service.getConnectedCount()).toBe(2);
	});

	test("playback commands reach only connections subscribed to the playback session", () => {
		const player = recordingSocket();
		service.register({ connectionId: "conn-player", userId: "user-test", profileId: "profile-test", socket: player.socket });

		expect(service.sendPlaybackCommand("play-sess-1", { type: "play" })).toBe(false);
		expect(service.subscribeToPlaybackSession("conn-player", "play-sess-1")).toBe(true);
		expect(service.sendPlaybackCommand("play-sess-1", { type: "seek", relative: -10 }, "remote-profile")).toBe(true);

		expect(player.messages.map((message) => JSON.parse(message))).toEqual([
			expect.objectContaining({
				type: "playback:command",
				payload: expect.objectContaining({ command: { type: "seek", relative: -10 }, senderProfileId: "remote-profile" }),
			}),
		]);

		service.unsubscribeFromPlaybackSession("conn-player", "play-sess-1");
		expect(service.sendPlaybackCommand("play-sess-1", { type: "pause" })).toBe(false);
		expect(player.messages).toHaveLength(1);
	});
});

describe("RealtimeService backpressure", () => {
	test("closes a client after five consecutive dropped sends, not before", () => {
		const slow = recordingSocket(() => 0);
		service.register({ connectionId: "conn-slow", userId: "user-slow", profileId: "profile-slow", socket: slow.socket });

		for (let attempt = 0; attempt < 4; attempt++) service.broadcast("plugin:enabled", {});
		expect(slow.closes).toEqual([]);
		expect(service.getConnectedCount()).toBe(1);

		service.broadcast("plugin:enabled", {});
		expect(slow.closes).toEqual([{ code: 1013, reason: "Client too slow" }]);
		expect(service.getConnectedCount()).toBe(0);
		expect(service.getStats().totalMessagesSent).toBe(0);
	});

	test("a delivered message resets the drop streak", () => {
		let sendResult = 0;
		const flaky = recordingSocket(() => sendResult);
		service.register({ connectionId: "conn-flaky", userId: "user-flaky", socket: flaky.socket });

		for (let attempt = 0; attempt < 4; attempt++) service.broadcast("plugin:enabled", {});
		sendResult = 1;
		service.broadcast("plugin:enabled", {});
		sendResult = 0;
		for (let attempt = 0; attempt < 4; attempt++) service.broadcast("plugin:enabled", {});

		expect(flaky.closes).toEqual([]);
		expect(service.getConnectedCount()).toBe(1);
		expect(messageTypes(flaky.messages)).toEqual(["plugin:enabled"]);
	});

	test("closes and unregisters a socket whose send throws, so later frames are not delivered", () => {
		const closes: Array<{ code: number | undefined; reason: string | undefined }> = [];
		let sends = 0;
		const broken = {
			send: () => {
				sends++;
				throw new Error("peer gone");
			},
			close: (code?: number, reason?: string) => {
				closes.push({ code, reason });
			},
		};
		service.register({ connectionId: "conn-broken", userId: "user-broken", socket: broken });

		service.broadcast("plugin:enabled", {});
		service.broadcast("plugin:enabled", {});

		expect(closes).toEqual([{ code: 1011, reason: "Send failed" }]);
		expect(sends).toBe(1);
		expect(service.getConnectedCount()).toBe(0);
	});

	test("reports an undelivered playback command when the subscriber's socket drops it", () => {
		const dropped = recordingSocket(() => 0);
		service.register({ connectionId: "conn-dropped", userId: "user-dropped", socket: dropped.socket });
		service.subscribeToPlaybackSession("conn-dropped", "play-sess");

		expect(service.sendPlaybackCommand("play-sess", { type: "play" })).toBe(false);
		expect(service.getConnectedCount()).toBe(1);
	});
});

describe("RealtimeService limits", () => {
	test("refuses an eleventh playback-session subscription on one connection", () => {
		const player = recordingSocket();
		service.register({ connectionId: "conn-player", userId: "user-test", socket: player.socket });

		for (let index = 0; index < 10; index++) {
			expect(service.subscribeToPlaybackSession("conn-player", `play-${index}`)).toBe(true);
		}
		expect(service.subscribeToPlaybackSession("conn-player", "play-10")).toBe(false);
		expect(service.isSubscribedToPlaybackSession("conn-player", "play-10")).toBe(false);
	});

	test("refuses the thirty-third connection for one user", () => {
		const rejected = recordingSocket();
		for (let index = 0; index < 32; index++) {
			service.register({ connectionId: `conn-${index}`, userId: "user-capped", socket: recordingSocket().socket });
		}
		expect(service.getConnectedCount()).toBe(32);

		service.register({ connectionId: "conn-over", userId: "user-capped", socket: rejected.socket });

		expect(service.getConnectedCount()).toBe(32);
		expect(rejected.closes.map((close) => close.code)).toEqual([1013]);
	});

	test("refuses a connection after the global ceiling", () => {
		const rejected = recordingSocket();
		for (let index = 0; index < 10_000; index++) {
			service.register({ connectionId: `conn-${index}`, userId: `user-${index}`, socket: recordingSocket().socket });
		}
		expect(service.getConnectedCount()).toBe(10_000);

		service.register({ connectionId: "conn-over", userId: "user-over", socket: rejected.socket });

		expect(service.getConnectedCount()).toBe(10_000);
		expect(rejected.closes.map((close) => close.code)).toEqual([1013]);
	});
});

describe("RealtimeService sequenced envelopes", () => {
	test("stamps each event with an increasing sequence and a versioned envelope", () => {
		service = new RealtimeService(() => FIXED_NOW);
		const conn = recordingSocket();
		service.register({ connectionId: "conn-1", userId: "user-1", profileId: "profile-1", socket: conn.socket });

		service.sendToProfile("profile-1", "notification:created", { id: "notif-1" });
		service.broadcast("plugin:enabled", {});

		expect(conn.messages.map((message) => JSON.parse(message))).toEqual([
			{
				version: 1,
				type: "notification:created",
				seq: 1,
				timestamp: FIXED_TIMESTAMP,
				data: { id: "notif-1" },
				payload: { id: "notif-1" },
				occurredAt: FIXED_TIMESTAMP,
			},
			{
				version: 1,
				type: "plugin:enabled",
				seq: 2,
				timestamp: FIXED_TIMESTAMP,
				data: {},
				payload: {},
				occurredAt: FIXED_TIMESTAMP,
			},
		]);
	});
});

describe("RealtimeService negotiated compact envelopes", () => {
	test("delivers the same data and sequence in each socket's negotiated shape", () => {
		service = new RealtimeService(() => FIXED_NOW);
		const compact = recordingSocket();
		const legacy = recordingSocket();
		service.register({ connectionId: "conn-compact", userId: "user-1", compact: true, socket: compact.socket });
		service.register({ connectionId: "conn-legacy", userId: "user-2", socket: legacy.socket });

		service.broadcast("notification:created", { id: "n1" });

		expect(compact.messages.map((message) => JSON.parse(message))).toEqual([
			{ version: 1, type: "notification:created", seq: 1, timestamp: FIXED_TIMESTAMP, data: { id: "n1" } },
		]);
		expect(legacy.messages.map((message) => JSON.parse(message))).toEqual([
			{
				version: 1,
				type: "notification:created",
				seq: 1,
				timestamp: FIXED_TIMESTAMP,
				data: { id: "n1" },
				payload: { id: "n1" },
				occurredAt: FIXED_TIMESTAMP,
			},
		]);
	});

	test("replays the shared buffer to both shapes in sequence order", () => {
		service = new RealtimeService(() => FIXED_NOW);
		service.sendToProfile("profile-1", "notification:created", { id: "n1" });
		service.sendToProfile("profile-1", "notification:created", { id: "n2" });

		const compact = recordingSocket();
		service.register({
			connectionId: "conn-compact-replay",
			userId: "user-1",
			profileId: "profile-1",
			compact: true,
			socket: compact.socket,
			resync: { since: 0, scope: "profile:profile-1" },
		});
		const legacy = recordingSocket();
		service.register({
			connectionId: "conn-legacy-replay",
			userId: "user-2",
			profileId: "profile-1",
			socket: legacy.socket,
			resync: { since: 0, scope: "profile:profile-1" },
		});

		expect(compact.messages.map((message) => JSON.parse(message))).toEqual([
			{ version: 1, type: "notification:created", seq: 1, timestamp: FIXED_TIMESTAMP, data: { id: "n1" } },
			{ version: 1, type: "notification:created", seq: 2, timestamp: FIXED_TIMESTAMP, data: { id: "n2" } },
			{ type: "resync.complete", version: 1, seq: 2, occurredAt: FIXED_TIMESTAMP },
		]);
		expect(legacy.messages.map((message) => JSON.parse(message))).toEqual([
			{
				version: 1,
				type: "notification:created",
				seq: 1,
				timestamp: FIXED_TIMESTAMP,
				data: { id: "n1" },
				payload: { id: "n1" },
				occurredAt: FIXED_TIMESTAMP,
			},
			{
				version: 1,
				type: "notification:created",
				seq: 2,
				timestamp: FIXED_TIMESTAMP,
				data: { id: "n2" },
				payload: { id: "n2" },
				occurredAt: FIXED_TIMESTAMP,
			},
			{ type: "resync.complete", version: 1, seq: 2, occurredAt: FIXED_TIMESTAMP },
		]);
	});

	test("holds a live frame in the negotiating socket's own shape until replay completes", () => {
		service = new RealtimeService(() => FIXED_NOW);
		service.sendToProfile("profile-1", "notification:created", { id: "before" });
		const compact = recordingSocket();
		const originalSend = compact.socket.send;
		let emitted = false;
		compact.socket.send = (message: string) => {
			const result = originalSend(message);
			if (!emitted && JSON.parse(message).type === "notification:created") {
				emitted = true;
				service.broadcast("plugin:enabled", {});
			}

			return result;
		};

		service.register({
			connectionId: "conn-compact-live",
			userId: "user-1",
			profileId: "profile-1",
			compact: true,
			socket: compact.socket,
			resync: { since: 0, scope: "profile:profile-1" },
		});

		expect(compact.messages.map((message) => JSON.parse(message))).toEqual([
			{ version: 1, type: "notification:created", seq: 1, timestamp: FIXED_TIMESTAMP, data: { id: "before" } },
			{ type: "resync.complete", version: 1, seq: 1, occurredAt: FIXED_TIMESTAMP },
			{ version: 1, type: "plugin:enabled", seq: 2, timestamp: FIXED_TIMESTAMP, data: {} },
		]);
		expect(emitted).toBe(true);
	});
});

describe("RealtimeService resync replay drops", () => {
	test("resets instead of reporting complete when a replay frame is dropped for a slow client", () => {
		service = new RealtimeService(() => FIXED_NOW);
		service.sendToProfile("profile-1", "notification:created", { id: "n1" });
		service.sendToProfile("profile-1", "notification:created", { id: "n2" });
		// The first replay frame is dropped by the transport; everything after drains.
		let sends = 0;
		const slow = recordingSocket(() => (++sends === 1 ? 0 : 1));

		service.register({
			connectionId: "conn-slow-replay",
			userId: "user-1",
			profileId: "profile-1",
			compact: true,
			socket: slow.socket,
			resync: { since: 0, scope: "profile:profile-1" },
		});

		// No resync.complete after a dropped frame: the client is reset from the
		// last delivered seq (0 — nothing was delivered yet) and must resync again.
		expect(slow.messages.map((message) => JSON.parse(message))).toEqual([
			{ type: "resync.reset", version: 1, seq: 0, reason: "gap", occurredAt: FIXED_TIMESTAMP },
		]);
		// The dropped replay frame never counted as sent; only the reset did.
		expect(service.getStats().totalMessagesSent).toBe(1);

		service.resync("conn-slow-replay", { since: 0, scope: "profile:profile-1" });

		expect(slow.messages.map((message) => JSON.parse(message))).toEqual([
			{ type: "resync.reset", version: 1, seq: 0, reason: "gap", occurredAt: FIXED_TIMESTAMP },
			{ version: 1, type: "notification:created", seq: 1, timestamp: FIXED_TIMESTAMP, data: { id: "n1" } },
			{ version: 1, type: "notification:created", seq: 2, timestamp: FIXED_TIMESTAMP, data: { id: "n2" } },
			{ type: "resync.complete", version: 1, seq: 2, occurredAt: FIXED_TIMESTAMP },
		]);
	});
});

describe("RealtimeService shared-sequence fan-out to users", () => {
	test("stamps one shared sequence on a room message delivered to every member socket", () => {
		service = new RealtimeService(() => FIXED_NOW);
		const user1Compact = recordingSocket();
		const user1Legacy = recordingSocket();
		const user2Legacy = recordingSocket();
		const user3Compact = recordingSocket();
		const outsider = recordingSocket();
		service.register({ connectionId: "conn-u1c", userId: "user-1", compact: true, socket: user1Compact.socket });
		service.register({ connectionId: "conn-u1l", userId: "user-1", socket: user1Legacy.socket });
		service.register({ connectionId: "conn-u2", userId: "user-2", socket: user2Legacy.socket });
		service.register({ connectionId: "conn-u3", userId: "user-3", compact: true, socket: user3Compact.socket });
		service.register({ connectionId: "conn-out", userId: "user-9", socket: outsider.socket });

		service.broadcast("plugin:enabled", {});
		service.sendSerializedToUsers(["user-1", "user-2", "user-3"], "plugin:org.example:room", ROOM_PLAY);
		service.sendToUser("user-2", "notification:created", { id: "mid" });
		service.sendSerializedToUsers(["user-1", "user-2", "user-3"], "plugin:org.example:room", ROOM_CHAT);

		const enabledCompact = { version: 1, type: "plugin:enabled", seq: 1, timestamp: FIXED_TIMESTAMP, data: {} };
		const enabledLegacy = { ...enabledCompact, payload: {}, occurredAt: FIXED_TIMESTAMP };
		const playCompact = {
			version: 1,
			type: "plugin:org.example:room",
			seq: 2,
			timestamp: FIXED_TIMESTAMP,
			data: { roomId: "watch-1", type: "play", data: { position: 12 } },
		};
		const playLegacy = {
			...playCompact,
			payload: { roomId: "watch-1", type: "play", data: { position: 12 } },
			occurredAt: FIXED_TIMESTAMP,
		};
		const chatCompact = {
			version: 1,
			type: "plugin:org.example:room",
			seq: 4,
			timestamp: FIXED_TIMESTAMP,
			data: { roomId: "watch-1", type: "chat", data: { text: "hi" } },
		};
		const chatLegacy = {
			...chatCompact,
			payload: { roomId: "watch-1", type: "chat", data: { text: "hi" } },
			occurredAt: FIXED_TIMESTAMP,
		};
		const midLegacy = {
			version: 1,
			type: "notification:created",
			seq: 3,
			timestamp: FIXED_TIMESTAMP,
			data: { id: "mid" },
			payload: { id: "mid" },
			occurredAt: FIXED_TIMESTAMP,
		};

		expect(user1Compact.messages.map((message) => JSON.parse(message))).toEqual([enabledCompact, playCompact, chatCompact]);
		expect(user1Legacy.messages.map((message) => JSON.parse(message))).toEqual([enabledLegacy, playLegacy, chatLegacy]);
		expect(user2Legacy.messages.map((message) => JSON.parse(message))).toEqual([enabledLegacy, playLegacy, midLegacy, chatLegacy]);
		expect(user3Compact.messages.map((message) => (JSON.parse(message) as { seq: number }).seq)).toEqual([1, 2, 4]);
		expect(messageTypes(outsider.messages)).toEqual(["plugin:enabled"]);
		expect(service.getStats().totalMessagesSent).toBe(14);
	});
});

describe("RealtimeService shared-sequence replay", () => {
	test("replays a missed shared-sequence room message once after a member with two sockets reconnects", () => {
		service = new RealtimeService(() => FIXED_NOW);
		const user1Compact = recordingSocket();
		const user1Legacy = recordingSocket();
		const user2Legacy = recordingSocket();
		service.register({ connectionId: "conn-u1c", userId: "user-1", compact: true, socket: user1Compact.socket });
		service.register({ connectionId: "conn-u1l", userId: "user-1", socket: user1Legacy.socket });
		service.register({ connectionId: "conn-u2", userId: "user-2", socket: user2Legacy.socket });

		service.sendSerializedToUsers(["user-1", "user-2"], "plugin:org.example:room", ROOM_PLAY);
		service.unregister("conn-u1c");
		service.unregister("conn-u1l");
		service.sendSerializedToUsers(
			["user-1", "user-2"],
			"plugin:org.example:room",
			'{"roomId":"watch-1","type":"play","data":{"position":99}}',
		);
		service.sendToUser("user-2", "notification:created", { id: "mid" });

		const reconnected = recordingSocket();
		service.register({
			connectionId: "conn-u1-reconnect",
			userId: "user-1",
			socket: reconnected.socket,
			resync: { since: 1, scope: "user:user-1" },
		});
		const secondSocket = recordingSocket();
		service.register({ connectionId: "conn-u1-second", userId: "user-1", compact: true, socket: secondSocket.socket });
		service.sendSerializedToUsers(["user-1", "user-2"], "plugin:org.example:room", '{"roomId":"watch-1","type":"end","data":null}');

		expect(reconnected.messages.map((message) => JSON.parse(message))).toEqual([
			{
				version: 1,
				type: "plugin:org.example:room",
				seq: 2,
				timestamp: FIXED_TIMESTAMP,
				data: { roomId: "watch-1", type: "play", data: { position: 99 } },
				payload: { roomId: "watch-1", type: "play", data: { position: 99 } },
				occurredAt: FIXED_TIMESTAMP,
			},
			{ type: "resync.complete", version: 1, seq: 3, occurredAt: FIXED_TIMESTAMP },
			{
				version: 1,
				type: "plugin:org.example:room",
				seq: 4,
				timestamp: FIXED_TIMESTAMP,
				data: { roomId: "watch-1", type: "end", data: null },
				payload: { roomId: "watch-1", type: "end", data: null },
				occurredAt: FIXED_TIMESTAMP,
			},
		]);
		expect(secondSocket.messages).toEqual([
			`{"version":1,"type":"plugin:org.example:room","seq":4,"timestamp":"${FIXED_TIMESTAMP}","data":{"roomId":"watch-1","type":"end","data":null}}`,
		]);
		expect(user2Legacy.messages.map((message) => JSON.parse(message).seq)).toEqual([1, 2, 3, 4]);
		expect(messageTypes(user2Legacy.messages)).toEqual([
			"plugin:org.example:room",
			"plugin:org.example:room",
			"notification:created",
			"plugin:org.example:room",
		]);
	});
});

describe("RealtimeService shared-sequence duplicate users", () => {
	test("records one replay entry when a user is listed twice in a shared-sequence fan-out", () => {
		service = new RealtimeService(() => FIXED_NOW);
		const live = recordingSocket();
		service.register({ connectionId: "conn-live", userId: "user-1", socket: live.socket });

		service.sendSerializedToUsers(["user-1", "user-1"], "plugin:org.example:room", ROOM_PLAY);
		service.unregister("conn-live");

		const reconnected = recordingSocket();
		service.register({
			connectionId: "conn-reconnect",
			userId: "user-1",
			socket: reconnected.socket,
			resync: { since: 0, scope: "user:user-1" },
		});

		const playLegacy = {
			version: 1,
			type: "plugin:org.example:room",
			seq: 1,
			timestamp: FIXED_TIMESTAMP,
			data: { roomId: "watch-1", type: "play", data: { position: 12 } },
			payload: { roomId: "watch-1", type: "play", data: { position: 12 } },
			occurredAt: FIXED_TIMESTAMP,
		};

		expect(live.messages.map((message) => JSON.parse(message))).toEqual([playLegacy]);
		expect(reconnected.messages.map((message) => JSON.parse(message))).toEqual([
			playLegacy,
			{ type: "resync.complete", version: 1, seq: 1, occurredAt: FIXED_TIMESTAMP },
		]);
	});
});

describe("RealtimeService legacy envelope builds", () => {
	test("builds no legacy frame for a compact-only fan-out", () => {
		let builds = 0;
		service = new RealtimeService(
			() => FIXED_NOW,
			() => {
				builds++;

				return "";
			},
		);
		const compact = recordingSocket();
		service.register({ connectionId: "conn-compact-only", userId: "user-1", compact: true, socket: compact.socket });

		service.broadcast("notification:created", { id: "n1" });

		expect(builds).toBe(0);
		expect(compact.messages.map((message) => JSON.parse(message))).toEqual([
			{ version: 1, type: "notification:created", seq: 1, timestamp: FIXED_TIMESTAMP, data: { id: "n1" } },
		]);
	});

	test("delivers the identical legacy frame to a legacy socket in a mixed fan-out", () => {
		service = new RealtimeService(() => FIXED_NOW);
		const compact = recordingSocket();
		const legacy = recordingSocket();
		service.register({ connectionId: "conn-mixed-compact", userId: "user-1", compact: true, socket: compact.socket });
		service.register({ connectionId: "conn-mixed-legacy", userId: "user-2", socket: legacy.socket });

		service.broadcast("notification:created", { id: "café-😀" });

		expect(compact.messages).toEqual([
			`{"version":1,"type":"notification:created","seq":1,"timestamp":"${FIXED_TIMESTAMP}","data":{"id":"café-😀"}}`,
		]);
		expect(legacy.messages).toEqual([
			`{"version":1,"type":"notification:created","seq":1,"timestamp":"${FIXED_TIMESTAMP}","data":{"id":"café-😀"},"payload":{"id":"café-😀"},"occurredAt":"${FIXED_TIMESTAMP}"}`,
		]);
	});

	test("legacy byte length matches the delivered legacy frame for ASCII, emoji and CJK payloads", () => {
		for (const id of ["plain-ascii-id", "emoji-😀-id", "cjk-漢字-id"]) {
			const svc = new RealtimeService(() => FIXED_NOW);
			const compact = recordingSocket();
			const legacy = recordingSocket();
			svc.register({ connectionId: "conn-weigh-compact", userId: "user-1", compact: true, socket: compact.socket });
			svc.register({ connectionId: "conn-weigh-legacy", userId: "user-2", socket: legacy.socket });

			svc.broadcast("notification:created", { id });

			const compactFrame = compact.messages[0] ?? "";
			const legacyFrame = legacy.messages[0] ?? "";
			const wire = wireFromFrames(compactFrame, legacyFrame);
			expect(legacyByteLength(wire)).toBe(Buffer.byteLength(legacyFrame, "utf8"));
			svc.shutdown();
		}
	});

	test("legacy byte length is the literal delivered frame length for empty, ASCII, large, unicode and escaped payloads", () => {
		const cases: Array<{ run: (svc: RealtimeService) => void; expectedBytes: number }> = [
			{ run: (svc) => svc.broadcast("plugin:enabled", {}), expectedBytes: 147 },
			{ run: (svc) => svc.broadcast("notification:created", { id: "n1" }), expectedBytes: 171 },
			{ run: (svc) => svc.broadcast("notification:created", { id: "x".repeat(4096) }), expectedBytes: 8359 },
			{ run: (svc) => svc.broadcast("notification:created", { id: "café-😀" }), expectedBytes: 187 },
			{ run: (svc) => svc.broadcast("notification:created", { id: "cjk-漢字-id" }), expectedBytes: 193 },
			{ run: (svc) => svc.broadcast("notification:created", { id: "emoji-😀-id" }), expectedBytes: 193 },
			{ run: (svc) => svc.broadcast("notification:created", { id: 'a"b\nc\\d\te' }), expectedBytes: 193 },
			{ run: (svc) => svc.broadcast("worker:progress", { jobId: "job-1", workerId: "library-scan", percent: 42 }), expectedBytes: 256 },
			{ run: (svc) => svc.broadcast("playback:session:seeked", { sessionId: "play-1", startTime: 30 }), expectedBytes: 226 },
		];
		for (const { run, expectedBytes } of cases) {
			const svc = new RealtimeService(() => FIXED_NOW);
			const compact = recordingSocket();
			const legacy = recordingSocket();
			svc.register({ connectionId: "conn-matrix-compact", userId: "user-1", compact: true, socket: compact.socket });
			svc.register({ connectionId: "conn-matrix-legacy", userId: "user-2", socket: legacy.socket });

			run(svc);

			const compactFrame = compact.messages[0] ?? "";
			const legacyFrame = legacy.messages[0] ?? "";
			const wire = wireFromFrames(compactFrame, legacyFrame);
			expect(legacyByteLength(wire)).toBe(expectedBytes);
			expect(Buffer.byteLength(legacyFrame, "utf8")).toBe(expectedBytes);
			svc.shutdown();
		}
	});

	test("reads the clock once per event however many sockets receive it", () => {
		let reads = 0;
		service = new RealtimeService(() => {
			reads++;

			return FIXED_NOW;
		});
		const sockets = [recordingSocket(), recordingSocket(), recordingSocket()];
		for (const [index, client] of sockets.entries()) {
			service.register({ connectionId: `conn-clock-${index}`, userId: `user-clock-${index}`, socket: client.socket });
		}
		const before = reads;

		service.broadcast("notification:created", { id: "n1" });
		service.broadcast("plugin:enabled", {});

		// One read per event stamps the wire; socket count adds none.
		expect(reads - before).toBe(2);
		expect(service.getStats().totalMessagesSent).toBe(6);
		expect((sockets[0]?.messages ?? []).map((message) => (JSON.parse(message) as { timestamp: string }).timestamp)).toEqual([
			FIXED_TIMESTAMP,
			FIXED_TIMESTAMP,
		]);
	});
});

describe("RealtimeService serialization conversions", () => {
	test("keeps one timestamp within a millisecond and advances it on the next millisecond", () => {
		let now = FIXED_NOW;
		service = new RealtimeService(() => now);
		const compact = recordingSocket();
		const legacy = recordingSocket();
		service.register({ connectionId: "conn-memo-compact", userId: "user-1", compact: true, socket: compact.socket });
		service.register({ connectionId: "conn-memo-legacy", userId: "user-2", socket: legacy.socket });

		service.broadcast("notification:created", { id: "n1" });
		service.broadcast("notification:created", { id: "n2" });
		now = FIXED_NOW + 1;
		service.broadcast("notification:created", { id: "n3" });
		service.broadcast("notification:created", { id: "n4" });
		now = FIXED_NOW + 1000;
		service.broadcast("notification:created", { id: "n5" });

		expect(compact.messages).toEqual([
			`{"version":1,"type":"notification:created","seq":1,"timestamp":"${FIXED_TIMESTAMP}","data":{"id":"n1"}}`,
			`{"version":1,"type":"notification:created","seq":2,"timestamp":"${FIXED_TIMESTAMP}","data":{"id":"n2"}}`,
			`{"version":1,"type":"notification:created","seq":3,"timestamp":"${FIXED_TIMESTAMP_PLUS_1_MS}","data":{"id":"n3"}}`,
			`{"version":1,"type":"notification:created","seq":4,"timestamp":"${FIXED_TIMESTAMP_PLUS_1_MS}","data":{"id":"n4"}}`,
			`{"version":1,"type":"notification:created","seq":5,"timestamp":"${FIXED_TIMESTAMP_PLUS_1_S}","data":{"id":"n5"}}`,
		]);
		expect(legacy.messages).toEqual([
			`{"version":1,"type":"notification:created","seq":1,"timestamp":"${FIXED_TIMESTAMP}","data":{"id":"n1"},"payload":{"id":"n1"},"occurredAt":"${FIXED_TIMESTAMP}"}`,
			`{"version":1,"type":"notification:created","seq":2,"timestamp":"${FIXED_TIMESTAMP}","data":{"id":"n2"},"payload":{"id":"n2"},"occurredAt":"${FIXED_TIMESTAMP}"}`,
			`{"version":1,"type":"notification:created","seq":3,"timestamp":"${FIXED_TIMESTAMP_PLUS_1_MS}","data":{"id":"n3"},"payload":{"id":"n3"},"occurredAt":"${FIXED_TIMESTAMP_PLUS_1_MS}"}`,
			`{"version":1,"type":"notification:created","seq":4,"timestamp":"${FIXED_TIMESTAMP_PLUS_1_MS}","data":{"id":"n4"},"payload":{"id":"n4"},"occurredAt":"${FIXED_TIMESTAMP_PLUS_1_MS}"}`,
			`{"version":1,"type":"notification:created","seq":5,"timestamp":"${FIXED_TIMESTAMP_PLUS_1_S}","data":{"id":"n5"},"payload":{"id":"n5"},"occurredAt":"${FIXED_TIMESTAMP_PLUS_1_S}"}`,
		]);
	});

	test("quotes each type correctly when the type changes and changes back within one millisecond", () => {
		service = new RealtimeService(() => FIXED_NOW);
		const compact = recordingSocket();
		const legacy = recordingSocket();
		service.register({ connectionId: "conn-type-compact", userId: "user-1", compact: true, socket: compact.socket });
		service.register({ connectionId: "conn-type-legacy", userId: "user-2", socket: legacy.socket });

		service.broadcast("notification:created", { id: "n1" });
		service.broadcast("plugin:enabled", {});
		service.broadcast("notification:created", { id: "n2" });
		service.broadcast("worker:progress", { jobId: "job-1", workerId: "library-scan", percent: 42 });
		service.broadcast("plugin:enabled", {});

		expect(compact.messages).toEqual([
			`{"version":1,"type":"notification:created","seq":1,"timestamp":"${FIXED_TIMESTAMP}","data":{"id":"n1"}}`,
			`{"version":1,"type":"plugin:enabled","seq":2,"timestamp":"${FIXED_TIMESTAMP}","data":{}}`,
			`{"version":1,"type":"notification:created","seq":3,"timestamp":"${FIXED_TIMESTAMP}","data":{"id":"n2"}}`,
			`{"version":1,"type":"worker:progress","seq":4,"timestamp":"${FIXED_TIMESTAMP}","data":{"jobId":"job-1","workerId":"library-scan","percent":42}}`,
			`{"version":1,"type":"plugin:enabled","seq":5,"timestamp":"${FIXED_TIMESTAMP}","data":{}}`,
		]);
		expect(legacy.messages).toEqual([
			`{"version":1,"type":"notification:created","seq":1,"timestamp":"${FIXED_TIMESTAMP}","data":{"id":"n1"},"payload":{"id":"n1"},"occurredAt":"${FIXED_TIMESTAMP}"}`,
			`{"version":1,"type":"plugin:enabled","seq":2,"timestamp":"${FIXED_TIMESTAMP}","data":{},"payload":{},"occurredAt":"${FIXED_TIMESTAMP}"}`,
			`{"version":1,"type":"notification:created","seq":3,"timestamp":"${FIXED_TIMESTAMP}","data":{"id":"n2"},"payload":{"id":"n2"},"occurredAt":"${FIXED_TIMESTAMP}"}`,
			`{"version":1,"type":"worker:progress","seq":4,"timestamp":"${FIXED_TIMESTAMP}","data":{"jobId":"job-1","workerId":"library-scan","percent":42},"payload":{"jobId":"job-1","workerId":"library-scan","percent":42},"occurredAt":"${FIXED_TIMESTAMP}"}`,
			`{"version":1,"type":"plugin:enabled","seq":5,"timestamp":"${FIXED_TIMESTAMP}","data":{},"payload":{},"occurredAt":"${FIXED_TIMESTAMP}"}`,
		]);
	});
});

describe("RealtimeService resync replay", () => {
	test("replays missed events in order, once, then sends the current sequence", () => {
		service = new RealtimeService(() => FIXED_NOW);
		const before = recordingSocket();
		service.register({ connectionId: "conn-1", userId: "user-1", profileId: "profile-1", socket: before.socket });
		service.sendToProfile("profile-1", "notification:created", { id: "n1" });
		service.sendToProfile("profile-1", "notification:created", { id: "n2" });
		service.broadcast("plugin:enabled", {});
		service.unregister("conn-1");

		const replay = recordingSocket();
		service.register({
			connectionId: "conn-2",
			userId: "user-1",
			profileId: "profile-1",
			socket: replay.socket,
			resync: { since: 0, scope: "profile:profile-1" },
		});

		expect(replay.messages.map((message) => JSON.parse(message))).toEqual([
			{
				version: 1,
				type: "notification:created",
				seq: 1,
				timestamp: FIXED_TIMESTAMP,
				data: { id: "n1" },
				payload: { id: "n1" },
				occurredAt: FIXED_TIMESTAMP,
			},
			{
				version: 1,
				type: "notification:created",
				seq: 2,
				timestamp: FIXED_TIMESTAMP,
				data: { id: "n2" },
				payload: { id: "n2" },
				occurredAt: FIXED_TIMESTAMP,
			},
			{
				version: 1,
				type: "plugin:enabled",
				seq: 3,
				timestamp: FIXED_TIMESTAMP,
				data: {},
				payload: {},
				occurredAt: FIXED_TIMESTAMP,
			},
			{ type: "resync.complete", version: 1, seq: 3, occurredAt: FIXED_TIMESTAMP },
		]);
	});

	test("replays only scopes the authenticated connection is authorized for", () => {
		service = new RealtimeService(() => FIXED_NOW);
		service.sendToProfile("profile-2", "notification:created", { id: "other-profile" });
		service.sendToProfile("profile-1", "notification:created", { id: "own-profile" });

		const replay = recordingSocket();
		service.register({
			connectionId: "conn-2",
			userId: "user-1",
			profileId: "profile-1",
			socket: replay.socket,
			resync: { since: 0, scope: "profile:profile-1" },
		});

		const frames = replay.messages.map((message) => JSON.parse(message));
		expect(frames.map((frame: { type: string }) => frame.type)).toEqual(["notification:created", "resync.complete"]);
		expect(frames[0]).toMatchObject({ seq: 2, data: { id: "own-profile" } });
	});

	test("rejects a sequence claimed for a different profile", () => {
		service = new RealtimeService(() => FIXED_NOW);
		const replay = recordingSocket();

		service.register({
			connectionId: "conn-cross",
			userId: "user-1",
			profileId: "profile-1",
			socket: replay.socket,
			resync: { since: 0, scope: "profile:profile-2" },
		});

		expect(replay.messages).toEqual([]);
		expect(replay.closes).toEqual([{ code: 1008, reason: "Resync scope rejected" }]);
		expect(service.getConnectedCount()).toBe(0);
	});
});

describe("RealtimeService playback-session replay", () => {
	test("replays a subscribed playback session's missed events and omits another session's", () => {
		service = new RealtimeService(() => FIXED_NOW);
		const live = recordingSocket();
		service.register({
			connectionId: "conn-live",
			userId: "user-1",
			profileId: "profile-1",
			sessionId: "auth-1",
			socket: live.socket,
		});
		service.subscribeToPlaybackSession("conn-live", "play-1");
		service.sendToSession("play-1", "playback:session:seeked", { sessionId: "play-1", startTime: 30 });
		service.sendToSession("play-2", "playback:session:seeked", { sessionId: "play-2", startTime: 45 });
		service.unregister("conn-live");

		const replay = recordingSocket();
		service.register({
			connectionId: "conn-replay",
			userId: "user-1",
			profileId: "profile-1",
			sessionId: "auth-1",
			socket: replay.socket,
		});
		service.subscribeToPlaybackSession("conn-replay", "play-1");
		service.resync("conn-replay", { since: 0, scope: "profile:profile-1" });

		expect(replay.messages.map((message) => JSON.parse(message))).toEqual([
			{
				version: 1,
				type: "playback:session:seeked",
				seq: 1,
				timestamp: FIXED_TIMESTAMP,
				data: { sessionId: "play-1", startTime: 30 },
				payload: { sessionId: "play-1", startTime: 30 },
				occurredAt: FIXED_TIMESTAMP,
			},
			{ type: "resync.complete", version: 1, seq: 2, occurredAt: FIXED_TIMESTAMP },
		]);
	});
});

describe("RealtimeService replay byte cap", () => {
	test("keeps a burst of large events under the byte cap and replays the retained tail in order", () => {
		service = new RealtimeService(() => FIXED_NOW);
		// Each frame carries the payload twice (current + legacy alias), so one
		// megabyte of input serializes to roughly two megabytes on the wire.
		const payload = "x".repeat(1024 * 1024);
		for (let index = 1; index <= 6; index++) {
			service.sendToProfile("profile-1", "notification:created", { id: `${index}:${payload}` });
		}

		const replay = recordingSocket();
		service.register({
			connectionId: "conn-bytes",
			userId: "user-1",
			profileId: "profile-1",
			socket: replay.socket,
			resync: { since: 3, scope: "profile:profile-1" },
		});
		const eventMessages = replay.messages.filter((message) => (JSON.parse(message) as { type: string }).type === "notification:created");
		const events = eventMessages.map((message) => JSON.parse(message) as { type: string; seq: number });
		const replayedBytes = eventMessages.reduce((sum, message) => sum + Buffer.byteLength(message, "utf8"), 0);

		expect(events.map((frame) => frame.seq)).toEqual([4, 5, 6]);
		expect(replayedBytes).toBeLessThanOrEqual(RESYNC_BUFFER_MAX_BYTES);

		// A cursor before the retained tail is a gap: the byte cap really dropped
		// the older frames instead of only shortening this one replay.
		const tooOld = recordingSocket();
		service.register({
			connectionId: "conn-gap",
			userId: "user-1",
			profileId: "profile-1",
			socket: tooOld.socket,
			resync: { since: 0, scope: "profile:profile-1" },
		});

		expect(tooOld.messages.map((message) => (JSON.parse(message) as { type: string }).type)).toEqual(["resync.reset"]);
	});
});

describe("RealtimeService resync gaps", () => {
	test("asks for a full refetch when the buffered gap is older than 500 events", () => {
		service = new RealtimeService(() => FIXED_NOW);
		for (let index = 0; index < 501; index++) service.broadcast("plugin:enabled", {});

		const replay = recordingSocket();
		service.register({
			connectionId: "conn-gap",
			userId: "user-1",
			profileId: "profile-1",
			socket: replay.socket,
			resync: { since: 0, scope: "profile:profile-1" },
		});

		expect(replay.messages.map((message) => JSON.parse(message))).toEqual([
			{ type: "resync.reset", version: 1, seq: 501, reason: "gap", occurredAt: FIXED_TIMESTAMP },
		]);
	});

	test("asks for a full refetch when the replay window has expired", () => {
		let now = FIXED_NOW;
		service = new RealtimeService(() => now);
		service.broadcast("plugin:enabled", {});
		now += 300_001;
		service.broadcast("plugin:enabled", {});

		const replay = recordingSocket();
		service.register({
			connectionId: "conn-stale",
			userId: "user-1",
			profileId: "profile-1",
			socket: replay.socket,
			resync: { since: 0, scope: "profile:profile-1" },
		});

		expect(replay.messages.map((message) => JSON.parse(message))).toEqual([
			{ type: "resync.reset", version: 1, seq: 2, reason: "gap", occurredAt: "2023-11-14T22:18:20.001Z" },
		]);
	});

	test("replays the oldest retained frame when the cursor is one before it", () => {
		service = new RealtimeService(() => FIXED_NOW);
		for (let index = 0; index < 501; index++) service.broadcast("plugin:enabled", {});

		const replay = recordingSocket();
		service.register({
			connectionId: "conn-oldest",
			userId: "user-1",
			profileId: "profile-1",
			socket: replay.socket,
			resync: { since: 1, scope: "profile:profile-1" },
		});

		const frames = replay.messages.map((message) => JSON.parse(message));
		expect(frames).toHaveLength(501);
		expect(frames[0]).toEqual({
			version: 1,
			type: "plugin:enabled",
			seq: 2,
			timestamp: FIXED_TIMESTAMP,
			data: {},
			payload: {},
			occurredAt: FIXED_TIMESTAMP,
		});
		expect(frames.at(-1)).toEqual({ type: "resync.complete", version: 1, seq: 501, occurredAt: FIXED_TIMESTAMP });
	});

	test("closes a connection whose gap reset is dropped instead of leaving it silently behind", () => {
		service = new RealtimeService(() => FIXED_NOW);
		for (let index = 0; index < 501; index++) service.broadcast("plugin:enabled", {});

		const sent: string[] = [];
		const closes: Array<{ code: number | undefined; reason: string | undefined }> = [];
		const warnings: unknown[][] = [];
		activeStubs.push(
			stubMethod(service.logger, "warn", (...args: never[]) => {
				warnings.push(args);
			}),
		);
		const socket = {
			send: (message: string) => {
				// The gap reset is the one frame this socket cannot take.
				if (JSON.parse(message).type === "resync.reset") return 0;
				sent.push(message);

				return 1;
			},
			close: (code?: number, reason?: string) => {
				closes.push({ code, reason });
			},
		};

		service.register({ connectionId: "conn-gap-reset-drop", userId: "user-1", socket, resync: { since: 0 } });

		// The cursor is a gap, the queue is cleared and nothing else will tell the
		// client: a dropped reset closes the socket so it reconnects and resyncs.
		expect(closes).toEqual([{ code: 1013, reason: "Resync reset could not be delivered" }]);
		expect(sent).toEqual([]);
		expect(service.getConnectedCount()).toBe(0);
		// The close is an operator-visible loss, not a debug detail.
		expect(warnings).toEqual([
			[
				"Realtime resync reset could not be delivered; closing client",
				{ connectionId: "conn-gap-reset-drop", seq: 501, reason: "Resync reset could not be delivered" },
			],
		]);
	});

	test("keeps a connection whose gap reset is delivered", () => {
		service = new RealtimeService(() => FIXED_NOW);
		for (let index = 0; index < 501; index++) service.broadcast("plugin:enabled", {});

		const closes: Array<{ code: number | undefined; reason: string | undefined }> = [];
		const socket = {
			send: () => 1,
			close: (code?: number, reason?: string) => {
				closes.push({ code, reason });
			},
		};

		service.register({ connectionId: "conn-gap-reset-ok", userId: "user-1", socket, resync: { since: 0 } });

		expect(closes).toEqual([]);
		expect(service.getConnectedCount()).toBe(1);
	});
});

describe("RealtimeService replay boundary", () => {
	test("delivers an event emitted during replay once, after the completion marker", () => {
		service = new RealtimeService(() => FIXED_NOW);
		service.sendToProfile("profile-1", "notification:created", { id: "before" });

		const replay = recordingSocket();
		const send = replay.socket.send;
		let emitted = false;
		replay.socket.send = (message: string) => {
			const result = send(message);
			if (!emitted && JSON.parse(message).type === "notification:created") {
				emitted = true;
				service.broadcast("plugin:enabled", {});
			}

			return result;
		};
		service.register({
			connectionId: "conn-live",
			userId: "user-1",
			profileId: "profile-1",
			socket: replay.socket,
			resync: { since: 0, scope: "profile:profile-1" },
		});

		const frames = replay.messages.map((message) => JSON.parse(message));
		expect(frames.map((frame: { type: string; seq?: number }) => ({ type: frame.type, seq: frame.seq }))).toEqual([
			{ type: "notification:created", seq: 1 },
			{ type: "resync.complete", seq: 1 },
			{ type: "plugin:enabled", seq: 2 },
		]);
		expect(emitted).toBe(true);
	});

	test("sends only the completion marker when the cursor is already current", () => {
		service = new RealtimeService(() => FIXED_NOW);
		service.sendToProfile("profile-1", "notification:created", { id: "n1" });

		const replay = recordingSocket();
		service.register({
			connectionId: "conn-current",
			userId: "user-1",
			profileId: "profile-1",
			socket: replay.socket,
			resync: { since: 1, scope: "profile:profile-1" },
		});

		expect(replay.messages.map((message) => JSON.parse(message))).toEqual([
			{ type: "resync.complete", version: 1, seq: 1, occurredAt: FIXED_TIMESTAMP },
		]);
	});
});

describe("RealtimeService replay buffer wrap", () => {
	test("replays the retained tail after wrapping past three caps and resets a cursor before it", () => {
		service = new RealtimeService(() => FIXED_NOW);
		for (let index = 0; index < 1605; index++) service.broadcast("plugin:enabled", {});

		const boundary = recordingSocket();
		service.register({
			connectionId: "conn-wrap-boundary",
			userId: "user-1",
			compact: true,
			socket: boundary.socket,
			resync: { since: 1105 },
		});
		const gap = recordingSocket();
		service.register({
			connectionId: "conn-wrap-gap",
			userId: "user-1",
			compact: true,
			socket: gap.socket,
			resync: { since: 1104 },
		});

		const frames = boundary.messages.map((message) => JSON.parse(message));
		expect(frames).toHaveLength(501);
		expect(frames[0]).toEqual({ version: 1, type: "plugin:enabled", seq: 1106, timestamp: FIXED_TIMESTAMP, data: {} });
		expect(frames[1]).toEqual({ version: 1, type: "plugin:enabled", seq: 1107, timestamp: FIXED_TIMESTAMP, data: {} });
		expect(frames.at(-1)).toEqual({ type: "resync.complete", version: 1, seq: 1605, occurredAt: FIXED_TIMESTAMP });
		expect(gap.messages.map((message) => JSON.parse(message))).toEqual([
			{ type: "resync.reset", version: 1, seq: 1605, reason: "gap", occurredAt: FIXED_TIMESTAMP },
		]);
	});

	test("drops a whole multi-scope sequence group when trimming, so no member is told complete while missing it", () => {
		service = new RealtimeService(() => FIXED_NOW);
		service.sendSerializedToUsers(["user-1", "user-2", "user-3"], "plugin:org.example:room", ROOM_PLAY);
		for (let index = 0; index < 499; index++) service.broadcast("plugin:enabled", {});

		// Trimming one entry at a time kept user-3's entry: user-3 replayed seq 1
		// while user-1 was told resync.complete without ever seeing it. The group
		// is now atomic, so both are a gap and get a reset.
		const survivor = recordingSocket();
		service.register({
			connectionId: "conn-group-survivor",
			userId: "user-3",
			compact: true,
			socket: survivor.socket,
			resync: { since: 0 },
		});
		const dropped = recordingSocket();
		service.register({
			connectionId: "conn-group-dropped",
			userId: "user-1",
			compact: true,
			socket: dropped.socket,
			resync: { since: 0 },
		});

		const reset = { type: "resync.reset", version: 1, seq: 500, reason: "gap", occurredAt: FIXED_TIMESTAMP };
		expect(survivor.messages.map((message) => JSON.parse(message))).toEqual([reset]);
		expect(dropped.messages.map((message) => JSON.parse(message))).toEqual([reset]);
	});
});

describe("RealtimeService replay snapshot while trimming", () => {
	test("delivers every snapshot frame once when an event emitted during replay trims the buffer at the cap", () => {
		service = new RealtimeService(() => FIXED_NOW);
		for (let index = 0; index < 500; index++) service.broadcast("plugin:enabled", {});

		const replay = recordingSocket();
		const send = replay.socket.send;
		let emitted = false;
		replay.socket.send = (message: string) => {
			const result = send(message);
			if (!emitted && JSON.parse(message).type === "plugin:enabled") {
				emitted = true;
				service.broadcast("plugin:enabled", {});
			}

			return result;
		};
		service.register({
			connectionId: "conn-snapshot-trim",
			userId: "user-1",
			compact: true,
			socket: replay.socket,
			resync: { since: 0 },
		});

		const frames = replay.messages.map((message) => JSON.parse(message));
		expect(frames).toHaveLength(502);
		expect(frames[1]).toEqual({ version: 1, type: "plugin:enabled", seq: 2, timestamp: FIXED_TIMESTAMP, data: {} });
		expect(frames[499]).toEqual({ version: 1, type: "plugin:enabled", seq: 500, timestamp: FIXED_TIMESTAMP, data: {} });
		expect(frames[500]).toEqual({ type: "resync.complete", version: 1, seq: 500, occurredAt: FIXED_TIMESTAMP });
		expect(frames[501]).toEqual({ version: 1, type: "plugin:enabled", seq: 501, timestamp: FIXED_TIMESTAMP, data: {} });
		expect(emitted).toBe(true);
	});

	test("keeps addressing snapshot frames when the emit during replay compacts the buffer", () => {
		service = new RealtimeService(() => FIXED_NOW);
		// 1011 events leave the dropped prefix one below the compaction
		// threshold, so the emit during replay runs the compaction mid-replay.
		for (let index = 0; index < 1011; index++) service.broadcast("plugin:enabled", {});

		const replay = recordingSocket();
		const send = replay.socket.send;
		let emitted = false;
		replay.socket.send = (message: string) => {
			const result = send(message);
			if (!emitted && JSON.parse(message).type === "plugin:enabled") {
				emitted = true;
				service.broadcast("plugin:enabled", {});
			}

			return result;
		};
		service.register({
			connectionId: "conn-compact-replay",
			userId: "user-1",
			compact: true,
			socket: replay.socket,
			resync: { since: 511 },
		});

		const frames = replay.messages.map((message) => JSON.parse(message));
		expect(frames).toHaveLength(502);
		expect(frames[0]).toEqual({ version: 1, type: "plugin:enabled", seq: 512, timestamp: FIXED_TIMESTAMP, data: {} });
		expect(frames[1]).toEqual({ version: 1, type: "plugin:enabled", seq: 513, timestamp: FIXED_TIMESTAMP, data: {} });
		expect(frames[499]).toEqual({ version: 1, type: "plugin:enabled", seq: 1011, timestamp: FIXED_TIMESTAMP, data: {} });
		expect(frames[500]).toEqual({ type: "resync.complete", version: 1, seq: 1011, occurredAt: FIXED_TIMESTAMP });
		expect(frames[501]).toEqual({ version: 1, type: "plugin:enabled", seq: 1012, timestamp: FIXED_TIMESTAMP, data: {} });
		expect(emitted).toBe(true);
	});
});

describe("RealtimeService resync duplicate-sequence boundary", () => {
	test("resync skips every frame stamped with the cursor sequence after a multi-scope fan-out", () => {
		service = new RealtimeService(() => FIXED_NOW);
		service.broadcast("plugin:enabled", {});
		service.sendSerializedToUsers(["user-1", "user-2", "user-3"], "plugin:org.example:room", ROOM_PLAY);
		service.sendToUser("user-1", "notification:created", { id: "mid" });
		service.sendSerializedToUsers(["user-1", "user-2"], "plugin:org.example:room", ROOM_CHAT);
		service.sendToProfile("profile-1", "notification:created", { id: "own" });

		const atDuplicate2 = recordingSocket();
		service.register({
			connectionId: "conn-dup-2",
			userId: "user-1",
			profileId: "profile-1",
			socket: atDuplicate2.socket,
			resync: { since: 2, scope: "profile:profile-1" },
		});
		const atDuplicate4 = recordingSocket();
		service.register({
			connectionId: "conn-dup-4",
			userId: "user-1",
			profileId: "profile-1",
			socket: atDuplicate4.socket,
			resync: { since: 4, scope: "profile:profile-1" },
		});

		expect(atDuplicate2.messages.map((message) => JSON.parse(message))).toEqual([
			{
				version: 1,
				type: "notification:created",
				seq: 3,
				timestamp: FIXED_TIMESTAMP,
				data: { id: "mid" },
				payload: { id: "mid" },
				occurredAt: FIXED_TIMESTAMP,
			},
			{
				version: 1,
				type: "plugin:org.example:room",
				seq: 4,
				timestamp: FIXED_TIMESTAMP,
				data: { roomId: "watch-1", type: "chat", data: { text: "hi" } },
				payload: { roomId: "watch-1", type: "chat", data: { text: "hi" } },
				occurredAt: FIXED_TIMESTAMP,
			},
			{
				version: 1,
				type: "notification:created",
				seq: 5,
				timestamp: FIXED_TIMESTAMP,
				data: { id: "own" },
				payload: { id: "own" },
				occurredAt: FIXED_TIMESTAMP,
			},
			{ type: "resync.complete", version: 1, seq: 5, occurredAt: FIXED_TIMESTAMP },
		]);
		expect(atDuplicate4.messages.map((message) => JSON.parse(message))).toEqual([
			{
				version: 1,
				type: "notification:created",
				seq: 5,
				timestamp: FIXED_TIMESTAMP,
				data: { id: "own" },
				payload: { id: "own" },
				occurredAt: FIXED_TIMESTAMP,
			},
			{ type: "resync.complete", version: 1, seq: 5, occurredAt: FIXED_TIMESTAMP },
		]);
	});

	test("resync sends only the completion marker when the cursor is the final multi-scope sequence", () => {
		service = new RealtimeService(() => FIXED_NOW);
		service.sendSerializedToUsers(["user-1", "user-2"], "plugin:org.example:room", ROOM_PLAY);
		service.sendSerializedToUsers(["user-1", "user-2", "user-3"], "plugin:org.example:room", ROOM_CHAT);

		const atHead = recordingSocket();
		service.register({
			connectionId: "conn-dup-head",
			userId: "user-1",
			socket: atHead.socket,
			resync: { since: 2, scope: "user:user-1" },
		});
		const beforeHead = recordingSocket();
		service.register({
			connectionId: "conn-dup-before-head",
			userId: "user-1",
			socket: beforeHead.socket,
			resync: { since: 1, scope: "user:user-1" },
		});

		expect(atHead.messages.map((message) => JSON.parse(message))).toEqual([
			{ type: "resync.complete", version: 1, seq: 2, occurredAt: FIXED_TIMESTAMP },
		]);
		expect(beforeHead.messages.map((message) => JSON.parse(message))).toEqual([
			{
				version: 1,
				type: "plugin:org.example:room",
				seq: 2,
				timestamp: FIXED_TIMESTAMP,
				data: { roomId: "watch-1", type: "chat", data: { text: "hi" } },
				payload: { roomId: "watch-1", type: "chat", data: { text: "hi" } },
				occurredAt: FIXED_TIMESTAMP,
			},
			{ type: "resync.complete", version: 1, seq: 2, occurredAt: FIXED_TIMESTAMP },
		]);
	});
});

describe("RealtimeService stale liveness", () => {
	test("reaps a connection whose only traffic was delivered server heartbeats", () => {
		let now = FIXED_NOW;
		const originalNow = Date.now;
		Date.now = () => now;
		try {
			const client = recordingSocket();
			service.register({ connectionId: "conn-heartbeat-only", userId: "user-1", socket: client.socket });

			now = FIXED_NOW + 30_000;
			service.runStaleSweep();
			expect(messageTypes(client.messages)).toEqual(["ping"]);
			expect(client.closes).toEqual([]);

			now = FIXED_NOW + CLIENT_STALE_TIMEOUT_MS + 1;
			service.runStaleSweep();

			// The first heartbeat was delivered, yet it proves nothing about the peer.
			expect(client.closes).toEqual([{ code: 1000, reason: "Stale heartbeat" }]);
			expect(service.getConnectedCount()).toBe(0);
		} finally {
			Date.now = originalNow;
		}
	});

	test("keeps a connection alive while inbound frames arrive", () => {
		let now = FIXED_NOW;
		const originalNow = Date.now;
		Date.now = () => now;
		try {
			const client = recordingSocket();
			service.register({ connectionId: "conn-inbound", userId: "user-1", socket: client.socket });

			now = FIXED_NOW + 50_000;
			service.touch("conn-inbound");
			now = FIXED_NOW + CLIENT_STALE_TIMEOUT_MS + 1;
			service.runStaleSweep();
			expect(client.closes).toEqual([]);
			expect(service.getConnectedCount()).toBe(1);

			now += CLIENT_STALE_TIMEOUT_MS;
			service.runStaleSweep();
			expect(client.closes).toEqual([{ code: 1000, reason: "Stale heartbeat" }]);
			expect(service.getConnectedCount()).toBe(0);
		} finally {
			Date.now = originalNow;
		}
	});

	test("reaps every stale connection in one sweep while removing them mid-iteration", () => {
		let now = FIXED_NOW;
		const originalNow = Date.now;
		Date.now = () => now;
		try {
			const first = recordingSocket();
			const fresh = recordingSocket();
			const last = recordingSocket();
			service.register({ connectionId: "conn-first", userId: "user-1", socket: first.socket });
			service.register({ connectionId: "conn-fresh", userId: "user-2", socket: fresh.socket });
			service.register({ connectionId: "conn-last", userId: "user-3", socket: last.socket });

			now = FIXED_NOW + CLIENT_STALE_TIMEOUT_MS + 1;
			service.touch("conn-fresh");
			service.runStaleSweep();

			// The loop walks the live registry: deleting the first entry must not
			// skip the entry after it.
			expect(first.closes).toEqual([{ code: 1000, reason: "Stale heartbeat" }]);
			expect(fresh.closes).toEqual([]);
			expect(last.closes).toEqual([{ code: 1000, reason: "Stale heartbeat" }]);
			expect(service.getConnectedCount()).toBe(1);
		} finally {
			Date.now = originalNow;
		}
	});
});

describe("RealtimeService session disconnect", () => {
	test("closing an auth session unregisters its sockets and reports how many closed", () => {
		const first = recordingSocket();
		const second = recordingSocket();
		const other = recordingSocket();
		service.register({ connectionId: "conn-1", userId: "user-1", sessionId: "auth-1", socket: first.socket });
		service.register({ connectionId: "conn-2", userId: "user-1", sessionId: "auth-1", socket: second.socket });
		service.register({ connectionId: "conn-3", userId: "user-1", sessionId: "auth-2", socket: other.socket });

		expect(service.disconnectAuthSession("auth-1")).toBe(2);

		expect(first.closes.map((close) => close.code)).toEqual([4001]);
		expect(second.closes.map((close) => close.code)).toEqual([4001]);
		expect(other.closes).toEqual([]);
		expect(service.getConnectedCount()).toBe(1);
	});
});

describe("RealtimeService replay order", () => {
	test("replays ten missed events in sequence order before the completion marker", () => {
		service = new RealtimeService(() => FIXED_NOW);
		for (let index = 1; index <= 10; index++) {
			service.sendToProfile("profile-1", "notification:created", { id: `n${index}` });
		}

		const replay = recordingSocket();
		service.register({
			connectionId: "conn-ten",
			userId: "user-1",
			profileId: "profile-1",
			socket: replay.socket,
			resync: { since: 0 },
		});

		const frames = replay.messages.map((message) => JSON.parse(message));
		expect(frames.map((frame: { type: string; seq: number }) => `${frame.type}:${frame.seq}`)).toEqual([
			"notification:created:1",
			"notification:created:2",
			"notification:created:3",
			"notification:created:4",
			"notification:created:5",
			"notification:created:6",
			"notification:created:7",
			"notification:created:8",
			"notification:created:9",
			"notification:created:10",
			"resync.complete:10",
		]);
	});
});

describe("RealtimeService resync queue overflow", () => {
	test("sends one reset from the last replayed sequence after 2,000 queued frames are exceeded", () => {
		service = new RealtimeService(() => FIXED_NOW);
		service.broadcast("plugin:enabled", {});

		const replay = recordingSocket();
		const send = replay.socket.send;
		let burstSent = false;
		replay.socket.send = (message: string) => {
			const result = send(message);
			if (!burstSent && JSON.parse(message).type === "plugin:enabled") {
				burstSent = true;
				// 2,001 live events arrive while the replay is in progress. The
				// 2,001st crosses the message bound and must reset the client.
				for (let index = 0; index < 2_001; index++) service.broadcast("plugin:enabled", {});
			}

			return result;
		};

		service.register({
			connectionId: "conn-count",
			userId: "user-1",
			socket: replay.socket,
			resync: { since: 0 },
		});

		const frames = replay.messages.map((message) => JSON.parse(message));
		expect(frames.filter((frame: { type: string }) => frame.type === "resync.reset")).toEqual([
			{ type: "resync.reset", version: 1, seq: 1, reason: "gap", occurredAt: FIXED_TIMESTAMP },
		]);
		expect(messageTypes(replay.messages)).toEqual(["plugin:enabled", "resync.reset"]);
	});

	test("sends one reset from the last replayed sequence after the queued frames pass 8 MiB", () => {
		service = new RealtimeService(() => FIXED_NOW);
		service.broadcast("plugin:enabled", {});

		const replay = recordingSocket();
		const send = replay.socket.send;
		let burstSent = false;
		replay.socket.send = (message: string) => {
			const result = send(message);
			if (!burstSent && JSON.parse(message).type === "plugin:enabled") {
				burstSent = true;
				// The envelope carries both `data` and `payload`, so a 5 MiB
				// payload serializes to about 10 MiB — past the queue's byte cap.
				service.broadcast("notification:created", { id: "x".repeat(5 * 1024 * 1024) });
			}

			return result;
		};

		service.register({
			connectionId: "conn-bytes",
			userId: "user-1",
			socket: replay.socket,
			resync: { since: 0 },
		});

		const frames = replay.messages.map((message) => JSON.parse(message));
		expect(frames.filter((frame: { type: string }) => frame.type === "resync.reset")).toEqual([
			{ type: "resync.reset", version: 1, seq: 1, reason: "gap", occurredAt: FIXED_TIMESTAMP },
		]);
		expect(messageTypes(replay.messages)).toEqual(["plugin:enabled", "resync.reset"]);
	});

	test("closes a connection whose reset frame is dropped instead of leaving it silently behind", () => {
		service = new RealtimeService(() => FIXED_NOW);
		service.broadcast("plugin:enabled", {});

		const sent: string[] = [];
		const closes: Array<{ code: number | undefined; reason: string | undefined }> = [];
		let burstSent = false;
		const socket = {
			send: (message: string) => {
				if (!burstSent && JSON.parse(message).type === "plugin:enabled") {
					burstSent = true;
					for (let index = 0; index < 2_001; index++) service.broadcast("plugin:enabled", {});
				}
				// The overflow reset is the one frame this socket cannot take.
				if (JSON.parse(message).type === "resync.reset") return 0;
				sent.push(message);

				return 1;
			},
			close: (code?: number, reason?: string) => {
				closes.push({ code, reason });
			},
		};

		service.register({ connectionId: "conn-reset-drop", userId: "user-1", socket, resync: { since: 0 } });
		service.broadcast("notification:created", { id: "after" });

		// The queue was cleared and resyncPending is false: a dropped reset would
		// leave the client missing events while the connection stays open. It is
		// closed instead, so the client reconnects and resyncs from `since`.
		expect(closes).toEqual([{ code: 1013, reason: "Resync reset could not be delivered" }]);
		expect(messageTypes(sent)).toEqual(["plugin:enabled"]);
	});
});

describe("RealtimeService resync queue byte accounting", () => {
	test("delivers a 5 MiB live frame queued during replay to a compact socket under the byte cap", () => {
		service = new RealtimeService(() => FIXED_NOW);
		service.broadcast("plugin:enabled", {});

		const replay = recordingSocket();
		const send = replay.socket.send;
		let burstSent = false;
		replay.socket.send = (message: string) => {
			const result = send(message);
			if (!burstSent && JSON.parse(message).type === "plugin:enabled") {
				burstSent = true;
				// The compact frame for this payload is 5,242,987 bytes, under
				// the queue's 8 MiB cap, so it queues instead of resetting.
				service.broadcast("notification:created", { id: "x".repeat(5 * 1024 * 1024) });
			}

			return result;
		};

		service.register({
			connectionId: "conn-compact-bytes",
			userId: "user-1",
			compact: true,
			socket: replay.socket,
			resync: { since: 0 },
		});

		const frames = replay.messages.map((message) => JSON.parse(message) as { type: string; seq: number; data?: { id: string } });
		expect(frames.map((frame) => frame.type)).toEqual(["plugin:enabled", "resync.complete", "notification:created"]);
		expect(frames.map((frame) => frame.seq)).toEqual([1, 1, 2]);
		expect(frames[2]?.data?.id.length).toBe(5_242_880);
	});

	test("resets a legacy socket on the 1,004th queued 4 KiB live frame during replay", () => {
		service = new RealtimeService(() => FIXED_NOW);
		service.sendToProfile("profile-1", "notification:created", { id: "before" });

		const replay = recordingSocket();
		const send = replay.socket.send;
		let emitted = 0;
		replay.socket.send = (message: string) => {
			const result = send(message);
			if (emitted === 0 && JSON.parse(message).type === "notification:created") {
				// Each legacy frame weighs about 8.4 KB, so the queued bytes
				// pass 8 MiB on the 1,004th live frame and reset the client.
				for (let index = 0; index < 1500; index++) {
					service.sendToProfile("profile-1", "notification:created", { id: "x".repeat(4096) });
					emitted++;
					const last = replay.messages.at(-1) ?? "";
					if (last.includes("resync.reset")) break;
				}
			}

			return result;
		};

		service.register({
			connectionId: "conn-legacy-queue-bytes",
			userId: "user-1",
			profileId: "profile-1",
			socket: replay.socket,
			resync: { since: 0, scope: "profile:profile-1" },
		});

		expect(emitted).toBe(1004);
		expect(messageTypes(replay.messages)).toEqual(["notification:created", "resync.reset"]);
		expect(replay.messages.map((message) => JSON.parse(message))).toEqual([
			{
				version: 1,
				type: "notification:created",
				seq: 1,
				timestamp: FIXED_TIMESTAMP,
				data: { id: "before" },
				payload: { id: "before" },
				occurredAt: FIXED_TIMESTAMP,
			},
			{ type: "resync.reset", version: 1, seq: 1, reason: "gap", occurredAt: FIXED_TIMESTAMP },
		]);
	});

	test("delivers live frames normally after a reset cleared the queue", () => {
		service = new RealtimeService(() => FIXED_NOW);
		service.broadcast("plugin:enabled", {});

		const replay = recordingSocket();
		const send = replay.socket.send;
		let burstSent = false;
		replay.socket.send = (message: string) => {
			const result = send(message);
			if (!burstSent && JSON.parse(message).type === "plugin:enabled") {
				burstSent = true;
				for (let index = 0; index < 2_001; index++) service.broadcast("plugin:enabled", {});
			}

			return result;
		};

		service.register({
			connectionId: "conn-after-reset",
			userId: "user-1",
			socket: replay.socket,
			resync: { since: 0 },
		});
		service.broadcast("notification:created", { id: "after-reset" });

		const frames = replay.messages.map((message) => JSON.parse(message));
		expect(frames.at(-1)).toMatchObject({ type: "notification:created", seq: 2_003, data: { id: "after-reset" } });
		expect(frames.filter((frame: { type: string }) => frame.type === "resync.reset")).toHaveLength(1);
	});
});

describe("RealtimeService admin fan-out", () => {
	test("sends a system event to admin sockets without a role lookup", async () => {
		service = new RealtimeService(() => FIXED_NOW);
		const lookup = stubMethod(usersRepository, "findAdminIdsByUserIds", () => {
			throw new Error("role lookup on the live admin path");
		});
		activeStubs.push(lookup);
		const admin = recordingSocket();
		const viewer = recordingSocket();
		service.register({ connectionId: "conn-admin", userId: "user-admin", isAdmin: true, socket: admin.socket });
		service.register({ connectionId: "conn-viewer", userId: "user-viewer", socket: viewer.socket });

		await service.sendToAdmins("system.rescue_state", { state: "low" });

		expect(admin.messages.map((message) => JSON.parse(message))).toEqual([
			{
				version: 1,
				type: "system.rescue_state",
				seq: 1,
				timestamp: FIXED_TIMESTAMP,
				data: { state: "low" },
				payload: { state: "low" },
				occurredAt: FIXED_TIMESTAMP,
			},
		]);
		expect(viewer.messages).toEqual([]);
		expect(lookup.calls).toEqual([]);
	});

	test("leaves a revoked admin socket off system events", async () => {
		service = new RealtimeService(() => FIXED_NOW);
		const lookup = stubMethod(usersRepository, "findAdminIdsByUserIds", () => new Set<string>());
		activeStubs.push(lookup);
		const revoked = recordingSocket();
		const active = recordingSocket();
		service.register({
			connectionId: "conn-revoked",
			userId: "user-revoked",
			sessionId: "auth-revoked",
			isAdmin: true,
			socket: revoked.socket,
		});
		service.register({ connectionId: "conn-active", userId: "user-active", isAdmin: true, socket: active.socket });

		expect(service.disconnectAuthSession("auth-revoked")).toBe(1);
		await service.sendToAdmins("system.resource_alert", { code: "cpu" });

		expect(revoked.messages).toEqual([]);
		expect(active.messages.map((message) => JSON.parse(message))).toMatchObject([
			{ type: "system.resource_alert", seq: 1, data: { code: "cpu" } },
		]);
		expect(lookup.calls).toEqual([]);
	});
});

describe("RealtimeService admin fan-out index", () => {
	test("replays an admin event recorded while no admin was connected to a later admin reconnect", () => {
		service = new RealtimeService(() => FIXED_NOW);
		const viewer = recordingSocket();
		service.register({ connectionId: "conn-viewer", userId: "user-viewer", socket: viewer.socket });

		service.broadcastToAdmins("system.resource_alert", { code: "cpu" });

		const admin = recordingSocket();
		service.register({
			connectionId: "conn-admin",
			userId: "user-admin",
			isAdmin: true,
			socket: admin.socket,
			resync: { since: 0 },
		});

		expect(viewer.messages).toEqual([]);
		expect(admin.messages.map((message) => JSON.parse(message))).toEqual([
			{
				version: 1,
				type: "system.resource_alert",
				seq: 1,
				timestamp: FIXED_TIMESTAMP,
				data: { code: "cpu" },
				payload: { code: "cpu" },
				occurredAt: FIXED_TIMESTAMP,
			},
			{ type: "resync.complete", version: 1, seq: 1, occurredAt: FIXED_TIMESTAMP },
		]);
	});

	test("stops admin events to an unregistered admin socket and resumes them for its replacement socket", () => {
		service = new RealtimeService(() => FIXED_NOW);
		const first = recordingSocket();
		const second = recordingSocket();
		const viewer = recordingSocket();
		service.register({ connectionId: "conn-admin-1", userId: "user-admin-1", isAdmin: true, socket: first.socket });
		service.register({ connectionId: "conn-admin-2", userId: "user-admin-2", isAdmin: true, socket: second.socket });
		service.register({ connectionId: "conn-viewer", userId: "user-viewer", socket: viewer.socket });

		service.unregister("conn-admin-1");
		service.broadcastToAdmins("system.resource_alert", { code: "one" });

		const replacement = recordingSocket();
		service.register({ connectionId: "conn-admin-1b", userId: "user-admin-1", isAdmin: true, socket: replacement.socket });
		service.broadcastToAdmins("system.resource_alert", { code: "two" });

		const firstAlert = {
			version: 1,
			type: "system.resource_alert",
			seq: 1,
			timestamp: FIXED_TIMESTAMP,
			data: { code: "one" },
			payload: { code: "one" },
			occurredAt: FIXED_TIMESTAMP,
		};
		const secondAlert = {
			version: 1,
			type: "system.resource_alert",
			seq: 2,
			timestamp: FIXED_TIMESTAMP,
			data: { code: "two" },
			payload: { code: "two" },
			occurredAt: FIXED_TIMESTAMP,
		};
		expect(first.messages).toEqual([]);
		expect(second.messages.map((message) => JSON.parse(message))).toEqual([firstAlert, secondAlert]);
		expect(replacement.messages.map((message) => JSON.parse(message))).toEqual([secondAlert]);
		expect(viewer.messages).toEqual([]);
	});
});

describe("RealtimeService api key sockets", () => {
	test("closing a revoked key's sockets leaves the sockets of other keys and sessions open", () => {
		const revoked = recordingSocket();
		const other = recordingSocket();
		const cookie = recordingSocket();
		service.register({ connectionId: "c-key-1", userId: "user-1", apiKeyId: "key-1", socket: revoked.socket });
		service.register({ connectionId: "c-key-2", userId: "user-1", apiKeyId: "key-2", socket: other.socket });
		service.register({ connectionId: "c-cookie", userId: "user-1", sessionId: "s-1", socket: cookie.socket });

		expect(service.disconnectApiKey("key-1")).toBe(1);

		expect(revoked.closes).toHaveLength(1);
		expect(other.closes).toEqual([]);
		expect(cookie.closes).toEqual([]);
	});
});

describe("RealtimeService revalidation", () => {
	function connect(connectionId: string, userId: string) {
		const client = recordingSocket();
		service.register({ connectionId, userId, profileId: null, sessionId: `session-${userId}`, socket: client.socket });

		return client;
	}

	test("closes a blocked account with the auth code and a lapsed credential with a retryable one, sparing the rest", async () => {
		const banned = connect("conn-banned", "user-banned");
		const lapsed = connect("conn-lapsed", "user-lapsed");
		const healthy = connect("conn-healthy", "user-healthy");
		service.registerConnectionAuthorizer(({ userId }) => {
			if (userId === "user-banned") return Promise.resolve("revoked");

			return Promise.resolve(userId === "user-lapsed" ? "reauthenticate" : "ok");
		});

		expect(await service.revalidateConnections()).toBe(2);
		expect(banned.closes.map((close) => close.code)).toEqual([4001]);
		expect(lapsed.closes.map((close) => close.code)).toEqual([1013]);
		expect(healthy.closes).toEqual([]);
	});

	test("closes only the failing credential for reauthentication when the authorizer throws, and revalidates the rest", async () => {
		const failing = connect("conn-failing", "user-failing");
		const banned = connect("conn-banned-again", "user-banned-again");
		const healthy = connect("conn-healthy-again", "user-healthy-again");
		service.registerConnectionAuthorizer(({ userId }) => {
			if (userId === "user-failing") return Promise.reject(new Error("credential store unavailable"));
			if (userId === "user-banned-again") return Promise.resolve("revoked");

			return Promise.resolve("ok");
		});

		expect(await service.revalidateConnections()).toBe(2);
		expect(failing.closes.map((close) => close.code)).toEqual([1013]);
		expect(banned.closes.map((close) => close.code)).toEqual([4001]);
		expect(healthy.closes).toEqual([]);
	});
});
