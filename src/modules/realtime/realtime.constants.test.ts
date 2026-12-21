// awaits: sequential-file — each real socket server is started, driven and stopped before the next test

import { expect, test } from "bun:test";

import { Elysia } from "elysia";

import { REALTIME_WEBSOCKET_OPTIONS } from "./realtime.constants";

const MIB = 1024 * 1024;
const FRAME_BYTES = 64 * 1024;
const FRAME = "x".repeat(FRAME_BYTES);
/** Past Bun's 16 MiB default a drop is never reached within this bound; the configured buffer stops far earlier. */
const SEND_CEILING = 14 * MIB;
const HANDSHAKE =
	"GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
	"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n";

/** A client that completes the upgrade handshake and then stops reading, like a wedged consumer. */
async function connectStuckClient(port: number): Promise<{ end: () => void }> {
	const socket = await Bun.connect({
		hostname: "127.0.0.1",
		port,
		socket: {
			data() {
				// Deliberately never read: the kernel buffers fill and the server's send buffer grows.
			},
			open(connected) {
				connected.write(HANDSHAKE);
				connected.pause();
			},
		},
	});

	return {
		end: () => {
			socket.end();
		},
	};
}

test("a stuck realtime client is closed at the bounded send buffer instead of growing to Bun's 16 MiB default", async () => {
	let attemptedBytes = 0;
	let acceptedBytes = 0;
	let reachedDrop = false;
	let closed = false;
	const app = new Elysia({ websocket: REALTIME_WEBSOCKET_OPTIONS }).ws("/ws", {
		open(ws) {
			// Past the first backpressure signal Bun keeps buffering; 0 means the
			// message was dropped at the configured limit.
			while (attemptedBytes < SEND_CEILING) {
				const status = ws.send(FRAME);
				attemptedBytes += FRAME_BYTES;
				if (status > 0) acceptedBytes += status;
				if (status === 0) {
					reachedDrop = true;

					return;
				}
			}
		},
		close() {
			closed = true;
		},
	});
	app.listen(0);
	const client = await connectStuckClient(app.server?.port ?? 0);
	try {
		await Bun.sleep(500);
	} finally {
		client.end();
		await app.stop(true);
	}

	expect(reachedDrop).toBe(true);
	// What Bun buffered in user space once the drop came: everything attempted
	// beyond what the kernel absorbed. Default would be ~16 MiB here.
	expect(attemptedBytes - acceptedBytes).toBeLessThanOrEqual(8 * MIB + 8 * FRAME_BYTES);
	expect(closed).toBe(true);
});

test("a reading realtime client receives every frame with the bounded send buffer", async () => {
	const frames = Array.from({ length: 300 }, (_, index) => `frame-${index}`);
	const app = new Elysia({ websocket: REALTIME_WEBSOCKET_OPTIONS }).ws("/ws", {
		open(ws) {
			for (const frame of frames) ws.send(frame);
		},
	});
	app.listen(0);
	const received: string[] = [];
	try {
		const client = new WebSocket(`ws://127.0.0.1:${app.server?.port ?? 0}/ws`);
		await new Promise<void>((resolve, reject) => {
			client.addEventListener("message", (event) => {
				received.push(String(event.data));
				if (received.length === frames.length) resolve();
			});
			client.addEventListener("error", () => reject(new Error("realtime client errored")));
		});
		client.close();
	} finally {
		await app.stop(true);
	}

	expect(received).toEqual(frames);
});

test("an inbound frame over the 16 KiB transport bound is refused while one at the bound is accepted", async () => {
	const accepted: number[] = [];
	let closed = false;
	const app = new Elysia({ websocket: REALTIME_WEBSOCKET_OPTIONS }).ws("/ws", {
		message(_ws, message) {
			if (typeof message === "string") accepted.push(message.length);
		},
		close() {
			closed = true;
		},
	});
	app.listen(0);
	try {
		const client = new WebSocket(`ws://127.0.0.1:${app.server?.port ?? 0}/ws`);
		await new Promise<void>((resolve) => {
			client.addEventListener("open", () => resolve());
		});
		client.send("a".repeat(16 * 1024));
		client.send("b".repeat(16 * 1024 + 1));
		await Bun.sleep(200);
		client.close();
	} finally {
		await app.stop(true);
	}

	expect(accepted).toEqual([16 * 1024]);
	expect(closed).toBe(true);
});

test("the inbound bound is bytes: a multibyte frame under the old character bound is refused over 16 KiB", async () => {
	const accepted: number[] = [];
	const app = new Elysia({ websocket: REALTIME_WEBSOCKET_OPTIONS }).ws("/ws", {
		message(_ws, message) {
			if (typeof message === "string") accepted.push(message.length);
		},
	});
	app.listen(0);
	let closeCode = 0;
	try {
		const client = new WebSocket(`ws://127.0.0.1:${app.server?.port ?? 0}/ws`);
		// Resolves on the close the transport sends for the oversized frame; frames
		// on one socket are ordered, so the accepted one was handled before it.
		const closed = new Promise<number>((resolve) => {
			client.addEventListener("close", (event) => resolve(event.code));
		});
		await new Promise<void>((resolve) => {
			client.addEventListener("open", () => resolve());
		});
		// 5,000 '€' is 5,000 UTF-16 units but 15,000 UTF-8 bytes: inside the bound.
		client.send("€".repeat(5_000));
		// 8,192 '€' is 8,192 units - a character check accepts it - but 24,576 bytes.
		client.send("€".repeat(8_192));
		closeCode = await closed;
	} finally {
		await app.stop(true);
	}

	expect(accepted).toEqual([5_000]);
	expect(closeCode).toBe(1009);
});
