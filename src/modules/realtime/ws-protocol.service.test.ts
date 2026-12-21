import { afterEach, describe, expect, test } from "bun:test";

import { serverConfig } from "@/config/server/server.config";

import { checkPropertyAsync, custom } from "../../../tests/helpers/property.helper";
import { realtimeService } from "./realtime.service";
import { type ProtocolSocket, wsProtocol } from "./ws-protocol.service";

interface SocketDouble {
	socket: ProtocolSocket;
	sent: string[];
	closes: Array<{ code: number | undefined; reason: string | undefined }>;
}

const openSockets: ProtocolSocket[] = [];

function connect(resync?: { since: number; scope?: string }, compact = false, readOnly = false, profileId = "profile-1"): SocketDouble {
	const sent: string[] = [];
	const closes: Array<{ code: number | undefined; reason: string | undefined }> = [];
	const socket: ProtocolSocket = {
		raw: {
			send(data: string) {
				sent.push(data);

				return 1;
			},
			close(code, reason) {
				closes.push({ code, reason });
			},
		},
		send(data: string) {
			sent.push(data);

			return 1;
		},
		close(code, reason) {
			closes.push({ code, reason });
		},
	};
	openSockets.push(socket);
	wsProtocol.onOpen(socket, { userId: "user-1", profileId, sessionId: null, compact, readOnly, ...resync });

	return { socket, sent, closes };
}

afterEach(() => {
	for (const socket of openSockets.splice(0)) wsProtocol.onClose(socket);
});

function pingFrameOfLength(length: number): string {
	const prefix = '{"type":"ping","pad":"';
	const suffix = '"}';

	return `${prefix}${"x".repeat(length - prefix.length - suffix.length)}${suffix}`;
}

describe("wsProtocol inbound frame size", () => {
	test("answers a ping frame at the 16 KiB bound (16,384 ASCII bytes)", async () => {
		const { socket, sent } = connect();
		const frame = pingFrameOfLength(16_384);
		expect(frame.length).toBe(16_384);

		await wsProtocol.onMessage(socket, frame, "user-1");

		expect(sent.map((message) => JSON.parse(message).type)).toEqual(["pong"]);
	});

	test("ignores a ping frame one byte over the 16 KiB bound", async () => {
		const { socket, sent } = connect();
		const frame = pingFrameOfLength(16_385);
		expect(frame.length).toBe(16_385);

		await wsProtocol.onMessage(socket, frame, "user-1");

		expect(sent).toEqual([]);
	});

	test("ignores a multibyte ping frame under 16,384 characters but over 16 KiB", async () => {
		const { socket, sent } = connect();
		const prefix = '{"type":"ping","pad":"';
		const suffix = '"}';
		// 6,000 '€' is 6,000 UTF-16 units (a character check accepts it) but
		// 18,000 UTF-8 bytes, over the transport's 16 KiB byte bound.
		const frame = `${prefix}${"€".repeat(6_000)}${suffix}`;
		expect(frame.length).toBeLessThan(16_384);
		expect(Buffer.byteLength(frame, "utf8")).toBeGreaterThan(16 * 1024);

		await wsProtocol.onMessage(socket, frame, "user-1");

		expect(sent).toEqual([]);
	});
});

describe("wsProtocol pong frame", () => {
	test("answers a ping with the exact pong frame for that millisecond", async () => {
		const { socket, sent } = connect();
		const originalNow = Date.now;
		Date.now = () => 1_700_000_123_456;
		try {
			await wsProtocol.onMessage(socket, "ping", "user-1");
			await wsProtocol.onMessage(socket, "ping", "user-1");
		} finally {
			Date.now = originalNow;
		}

		expect(sent).toEqual([
			'{"type":"pong","occurredAt":"2023-11-14T22:15:23.456Z"}',
			'{"type":"pong","occurredAt":"2023-11-14T22:15:23.456Z"}',
		]);
	});
});

describe("wsProtocol inbound frame budget", () => {
	test("closes a connection that sends one frame over the per-window budget", async () => {
		const { socket, closes } = connect();
		for (let index = 0; index < 240; index++) await wsProtocol.onMessage(socket, "ping", "user-1");

		await wsProtocol.onMessage(socket, "ping", "user-1");

		expect(closes).toEqual([{ code: 1008, reason: "Message rate limit exceeded" }]);
	});
});

describe("wsProtocol handshake resync", () => {
	test("replays events from the handshake cursor for the authenticated profile", () => {
		// The replay buffer is process-wide: a fresh profile keeps an earlier test's events out of this replay.
		const profileId = `profile-${crypto.randomUUID()}`;
		realtimeService.sendToProfile(profileId, "notification:created", { id: "handshake-notif" });

		const { sent } = connect({ since: 0, scope: `profile:${profileId}` }, false, false, profileId);
		const frames = sent.map((message) => JSON.parse(message));
		expect(frames.map((frame: { type: string }) => frame.type)).toEqual(["notification:created", "resync.complete"]);
		expect(frames[0]).toMatchObject({ data: { id: "handshake-notif" } });
	});

	test("replays in the compact shape when the handshake negotiates it", () => {
		const profileId = `profile-${crypto.randomUUID()}`;
		realtimeService.sendToProfile(profileId, "notification:created", { id: "compact-handshake" });

		const { sent } = connect({ since: 0, scope: `profile:${profileId}` }, true, false, profileId);
		const frames = sent.map((message) => JSON.parse(message)) as Array<Record<string, unknown>>;
		const event = frames.at(-2);
		expect(Object.keys(event ?? {}).toSorted()).toEqual(["data", "seq", "timestamp", "type", "version"]);
		expect(event?.data).toEqual({ id: "compact-handshake" });
	});

	test("closes a handshake claiming another profile", () => {
		const { sent, closes } = connect({ since: 0, scope: "profile:profile-2" });

		expect(sent).toEqual([]);
		expect(closes).toEqual([{ code: 1008, reason: "Resync scope rejected" }]);
	});

	test("does not answer a frame from a handshake the registry refused", async () => {
		const { socket, sent } = connect({ since: 0, scope: "profile:profile-2" });
		sent.length = 0;

		await wsProtocol.onMessage(socket, "ping", "user-1");

		expect(sent).toEqual([]);
	});
});

describe("wsProtocol connection cleanup", () => {
	test("closing churned connections frees their rate-limit buckets for live clients", async () => {
		// One ping per churned connection: without the close-time release these
		// buckets fill the limiter past its cap and a fresh client is pooled
		// into the shared overflow bucket, whose budget earlier churn spent.
		const churned = serverConfig.api.rateLimit.maxBuckets + 300;
		for (let index = 0; index < churned; index++) {
			const { socket, sent } = connect();
			await wsProtocol.onMessage(socket, "ping", "user-1");
			expect(sent.map((message) => JSON.parse(message).type)).toEqual(["pong"]);
			wsProtocol.onClose(socket);
		}

		const first = connect();
		for (let index = 0; index < 240; index++) await wsProtocol.onMessage(first.socket, "ping", "user-1");
		const second = connect();
		await wsProtocol.onMessage(second.socket, "ping", "user-1");

		expect(first.sent).toHaveLength(240);
		expect(second.sent.map((message) => JSON.parse(message).type)).toEqual(["pong"]);
	});
});

describe("wsProtocol playback commands", () => {
	test("refuses a playback command from a read-only integration key", async () => {
		const { socket, sent } = connect(undefined, false, true);

		await wsProtocol.onMessage(
			socket,
			JSON.stringify({ type: "playback_command", sessionId: "missing-session", command: { type: "stop" }, requestId: "req-2" }),
			"user-1",
		);

		expect(sent.map((message) => JSON.parse(message))).toEqual([
			expect.objectContaining({ type: "playback_command_error", sessionId: "missing-session", error: "forbidden", requestId: "req-2" }),
		]);
	});

	test("replies with a not_found error for a command on an unknown session", async () => {
		const { socket, sent } = connect();

		await wsProtocol.onMessage(
			socket,
			JSON.stringify({ type: "playback_command", sessionId: "missing-session", command: { type: "play" }, requestId: "req-1" }),
			"user-1",
		);

		expect(sent.map((message) => JSON.parse(message))).toEqual([
			expect.objectContaining({ type: "playback_command_error", sessionId: "missing-session", error: "not_found", requestId: "req-1" }),
		]);
	});
});

test("a read-only key is refused every valid playback command, while a normal connection still looks the session up", async () => {
	await checkPropertyAsync(
		custom((random) => {
			const types = ["play", "pause", "seek", "stop", "setVolume"] as const;
			const type = types[Math.floor(random() * types.length)] ?? "stop";
			const command: Record<string, unknown> = { type };
			if (type === "seek") {
				command.position = Math.floor(random() * 1000);
				if (random() < 0.5) command.relative = Math.floor(random() * 20) - 10;
			}
			if (type === "setVolume") command.volume = random();
			const requestId = random() < 0.5 ? `req-${Math.floor(random() * 100)}` : undefined;

			return { command, requestId };
		}),
		async ({ command, requestId }) => {
			const frame = JSON.stringify({
				type: "playback_command",
				sessionId: "missing-session",
				command,
				...(requestId === undefined ? {} : { requestId }),
			});

			const readOnly = connect(undefined, false, true);
			await wsProtocol.onMessage(readOnly.socket, frame, "user-1");
			const readOnlyFrames = readOnly.sent.map((message) => JSON.parse(message) as Record<string, unknown>);
			expect(readOnlyFrames).toHaveLength(1);
			expect(readOnlyFrames[0]).toMatchObject({ type: "playback_command_error", sessionId: "missing-session", error: "forbidden" });
			expect(readOnlyFrames[0]?.requestId).toBe(requestId);

			const normal = connect();
			await wsProtocol.onMessage(normal.socket, frame, "user-1");
			const normalFrames = normal.sent.map((message) => JSON.parse(message) as Record<string, unknown>);
			expect(normalFrames).toHaveLength(1);
			expect(normalFrames[0]).toMatchObject({ type: "playback_command_error", sessionId: "missing-session", error: "not_found" });

			// Per-user connection cap is far below 100 runs: close each pair so
			// the next run registers instead of being refused at the cap.
			wsProtocol.onClose(readOnly.socket);
			wsProtocol.onClose(normal.socket);
		},
		{ runs: 100, seed: 0x57535052 },
	);
});
