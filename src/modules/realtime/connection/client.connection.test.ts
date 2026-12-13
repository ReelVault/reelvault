import { describe, expect, test } from "bun:test";
import { ClientConnection } from "./client.connection";

function connection(): ClientConnection {
	return new ClientConnection({
		connectionId: "conn-1",
		userId: "user-1",
		socket: { send: () => 1 },
	});
}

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

	test("stores the threaded timestamp as liveness on a delivered send", () => {
		const conn = connection();

		expect(conn.safeSend("frame", 1_700_000_000_000)).toBe("delivered");

		expect(conn.lastActiveAt).toBe(1_700_000_000_000);
	});

	test("leaves liveness unchanged when a threaded send is dropped", () => {
		const conn = new ClientConnection({
			connectionId: "conn-drop",
			userId: "user-1",
			socket: { send: () => -1 },
		});
		conn.lastActiveAt = 1_600_000_000_000;

		expect(conn.safeSend("frame", 1_700_000_000_000)).toBe("dropped");

		expect(conn.lastActiveAt).toBe(1_600_000_000_000);
	});

	test("leaves liveness unchanged when a threaded send finds a closed socket", () => {
		const conn = new ClientConnection({
			connectionId: "conn-closed",
			userId: "user-1",
			socket: { send: () => 1, readyState: 2 },
		});
		conn.lastActiveAt = 1_600_000_000_000;

		expect(conn.safeSend("frame", 1_700_000_000_000)).toBe("closed");

		expect(conn.lastActiveAt).toBe(1_600_000_000_000);
	});

	test("defaults liveness to the wall clock when no timestamp is threaded through", () => {
		const conn = connection();
		conn.lastActiveAt = 1_600_000_000_000;
		const originalNow = Date.now;
		Date.now = () => 1_700_000_000_123;

		try {
			expect(conn.safeSend("frame")).toBe("delivered");
			expect(conn.lastActiveAt).toBe(1_700_000_000_123);
		} finally {
			Date.now = originalNow;
		}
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
