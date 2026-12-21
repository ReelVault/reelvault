import { describe, expect, test } from "bun:test";

import { ClientConnection } from "./client.connection";

function connection(): ClientConnection {
	return new ClientConnection({
		connectionId: "conn-1",
		userId: "user-1",
		socket: { send: () => 1 },
	});
}

describe("ClientConnection liveness and send outcomes", () => {
	test("records inbound frames as liveness", () => {
		const conn = connection();
		conn.lastInboundAt = 1_600_000_000_000;
		const originalNow = Date.now;
		Date.now = () => 1_700_000_000_123;

		try {
			conn.touch();
			expect(conn.lastInboundAt).toBe(1_700_000_000_123);
		} finally {
			Date.now = originalNow;
		}
	});

	test("a delivered send is not peer activity", () => {
		const conn = connection();
		conn.lastInboundAt = 1_600_000_000_000;

		expect(conn.safeSend("frame")).toBe("delivered");

		expect(conn.lastInboundAt).toBe(1_600_000_000_000);
	});

	test("closes the socket when a send throws", () => {
		const closes: Array<{ code: number | undefined; reason: string | undefined }> = [];
		const conn = new ClientConnection({
			connectionId: "conn-throw",
			userId: "user-1",
			socket: {
				send: () => {
					throw new Error("peer gone");
				},
				close: (code, reason) => {
					closes.push({ code, reason });
				},
			},
		});

		expect(conn.safeSend("frame")).toBe("closed");

		expect(closes).toEqual([{ code: 1011, reason: "Send failed" }]);
	});

	test("leaves liveness unchanged when a send is dropped", () => {
		const conn = new ClientConnection({
			connectionId: "conn-drop",
			userId: "user-1",
			socket: { send: () => 0 },
		});
		conn.lastInboundAt = 1_600_000_000_000;

		expect(conn.safeSend("frame")).toBe("dropped");

		expect(conn.lastInboundAt).toBe(1_600_000_000_000);
	});

	test("treats a backpressured send as accepted, not as a drop", () => {
		// Bun returns -1 while the message is still queued for a slow peer; only 0
		// is a loss (probed: every -1 frame arrived once the client read again).
		const conn = new ClientConnection({
			connectionId: "conn-backpressure",
			userId: "user-1",
			socket: { send: () => -1 },
		});

		for (let attempt = 0; attempt < 5; attempt++) {
			expect(conn.safeSend("frame")).toBe("delivered");
		}
	});

	test("treats an empty frame's zero send status as delivered", () => {
		// Bun returns 0 for a successful empty send: 0 is a loss only for a non-empty frame.
		const conn = new ClientConnection({
			connectionId: "conn-empty",
			userId: "user-1",
			socket: { send: () => 0 },
		});

		expect(conn.safeSend("")).toBe("delivered");
	});

	test("resets the drop streak on backpressure so only consecutive losses close the socket", () => {
		const statuses = [0, 0, 0, 0, -1, 0];
		const closes: Array<number | undefined> = [];
		const conn = new ClientConnection({
			connectionId: "conn-mixed",
			userId: "user-1",
			socket: {
				send: () => statuses.shift() ?? 1,
				close: (code) => {
					closes.push(code);
				},
			},
		});

		const outcomes = Array.from({ length: 6 }, () => conn.safeSend("frame"));

		// Four losses, one queued frame, one loss: the queued frame broke the streak, so no close.
		expect(outcomes).toEqual(["dropped", "dropped", "dropped", "dropped", "delivered", "dropped"]);
		expect(closes).toEqual([]);
	});

	test("leaves liveness unchanged when the socket is already closed", () => {
		const conn = new ClientConnection({
			connectionId: "conn-closed",
			userId: "user-1",
			socket: { send: () => 1, readyState: 2 },
		});
		conn.lastInboundAt = 1_600_000_000_000;

		expect(conn.safeSend("frame")).toBe("closed");

		expect(conn.lastInboundAt).toBe(1_600_000_000_000);
	});
});

describe("ClientConnection resync queue bounds", () => {
	test("drops the whole queue when a 2,001st live frame arrives", () => {
		const conn = connection();
		for (let index = 0; index < 2_000; index++) conn.queueWhileResyncing("frame", 5);
		expect(conn.pendingLiveCount).toBe(2_000);

		expect(conn.queueWhileResyncing("frame", 5)).toBe(false);

		expect(conn.pendingLiveCount).toBe(0);
		expect(conn.pendingLiveBytes).toBe(0);
		expect(conn.drainQueuedWhileResyncing()).toEqual([]);
	});

	test("drops the whole queue when live frames pass 8 MiB", () => {
		const conn = connection();
		expect(conn.queueWhileResyncing("x".repeat(4 * 1024 * 1024), 4_194_304)).toBe(true);
		expect(conn.pendingLiveBytes).toBe(4 * 1024 * 1024);

		expect(conn.queueWhileResyncing("x".repeat(4 * 1024 * 1024 + 1), 4_194_305)).toBe(false);

		expect(conn.pendingLiveCount).toBe(0);
		expect(conn.pendingLiveBytes).toBe(0);
	});

	test("weighs queued live frames by their threaded byte lengths", () => {
		const conn = connection();

		expect(conn.queueWhileResyncing("frame", 200)).toBe(true);
		expect(conn.queueWhileResyncing("frame", 4096)).toBe(true);

		expect(conn.pendingLiveBytes).toBe(4296);
		expect(conn.pendingLiveCount).toBe(2);
	});

	test("holds queued live frames totaling exactly 8 MiB and drops the queue one byte past it", () => {
		const conn = connection();

		expect(conn.queueWhileResyncing("first", 4_194_304)).toBe(true);
		expect(conn.queueWhileResyncing("second", 4_194_303)).toBe(true);
		expect(conn.queueWhileResyncing("third", 1)).toBe(true);

		expect(conn.pendingLiveBytes).toBe(8_388_608);
		expect(conn.pendingLiveCount).toBe(3);

		expect(conn.queueWhileResyncing("fourth", 1)).toBe(false);

		expect(conn.pendingLiveBytes).toBe(0);
		expect(conn.pendingLiveCount).toBe(0);
		expect(conn.drainQueuedWhileResyncing()).toEqual([]);
	});

	test("keeps queued frames in order below both bounds", () => {
		const conn = connection();
		conn.queueWhileResyncing("first", 5);
		conn.queueWhileResyncing("second", 6);

		expect(conn.drainQueuedWhileResyncing()).toEqual(["first", "second"]);
		expect(conn.pendingLiveCount).toBe(0);
	});
});
