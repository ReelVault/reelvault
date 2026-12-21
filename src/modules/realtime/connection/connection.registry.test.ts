import { describe, expect, test } from "bun:test";

import { ClientConnection } from "./client.connection";
import { ConnectionRegistry } from "./connection.registry";

function connection(connectionId: string, userId: string, sessionId?: string): ClientConnection {
	return new ClientConnection({
		connectionId,
		userId,
		sessionId,
		socket: { send: () => 1 },
	});
}

function connectionIds(connections: Iterable<ClientConnection>): string[] {
	return [...connections].map((conn) => conn.connectionId);
}

describe("ConnectionRegistry session lookup", () => {
	test("returns every connection bound to an auth session id", () => {
		const registry = new ConnectionRegistry();
		registry.add(connection("conn-auth-1", "user-1", "session-auth"));
		registry.add(connection("conn-auth-2", "user-1", "session-auth"));

		expect(connectionIds(registry.findConnectionsBySession("session-auth"))).toEqual(["conn-auth-1", "conn-auth-2"]);
	});

	test("returns every connection subscribed to a playback session id", () => {
		const registry = new ConnectionRegistry();
		registry.add(connection("conn-play-1", "user-1"));
		registry.add(connection("conn-play-2", "user-1"));
		registry.subscribePlaybackSession("conn-play-1", "session-play");
		registry.subscribePlaybackSession("conn-play-2", "session-play");

		expect(connectionIds(registry.findConnectionsBySession("session-play"))).toEqual(["conn-play-1", "conn-play-2"]);
	});

	test("sends once to a connection present in both session indexes", () => {
		const registry = new ConnectionRegistry();
		registry.add(connection("conn-both", "user-1", "session-shared"));
		registry.add(connection("conn-auth-only", "user-1", "session-shared"));
		registry.add(connection("conn-play-only", "user-1"));
		registry.subscribePlaybackSession("conn-both", "session-shared");
		registry.subscribePlaybackSession("conn-play-only", "session-shared");

		expect(connectionIds(registry.findConnectionsBySession("session-shared"))).toEqual(["conn-both", "conn-auth-only", "conn-play-only"]);
	});

	test("merges disjoint auth and playback connections for one session id", () => {
		const registry = new ConnectionRegistry();
		registry.add(connection("conn-auth-side", "user-1", "session-split"));
		registry.add(connection("conn-play-side", "user-1"));
		registry.subscribePlaybackSession("conn-play-side", "session-split");

		expect(connectionIds(registry.findConnectionsBySession("session-split"))).toEqual(["conn-auth-side", "conn-play-side"]);
	});

	test("returns no connections for an unknown session id", () => {
		const registry = new ConnectionRegistry();
		registry.add(connection("conn-1", "user-1", "session-known"));

		expect(connectionIds(registry.findConnectionsBySession("session-unknown"))).toEqual([]);
	});
});

describe("ConnectionRegistry per-user count", () => {
	test("counts zero for a user with no connections and tracks adds and removals", () => {
		const registry = new ConnectionRegistry();
		expect(registry.countByUser("user-1")).toBe(0);

		registry.add(connection("conn-1", "user-1"));
		registry.add(connection("conn-2", "user-1"));
		registry.add(connection("conn-3", "user-2"));
		expect(registry.countByUser("user-1")).toBe(2);
		expect(registry.countByUser("user-2")).toBe(1);

		registry.remove("conn-1");
		expect(registry.countByUser("user-1")).toBe(1);
	});
});

describe("ConnectionRegistry per-user iteration", () => {
	test("yields every connection of one user in registration order and nothing for an unknown user", () => {
		const registry = new ConnectionRegistry();
		registry.add(connection("conn-1", "user-1"));
		registry.add(connection("conn-2", "user-1"));
		registry.add(connection("conn-3", "user-2"));

		expect(connectionIds(registry.iterateConnectionsByUser("user-1"))).toEqual(["conn-1", "conn-2"]);
		expect(connectionIds(registry.iterateConnectionsByUser("user-missing"))).toEqual([]);
	});
});
