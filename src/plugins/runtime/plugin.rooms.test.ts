import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
	PLUGIN_ROOM_MAX_MEMBERS,
	PLUGIN_ROOM_MAX_MESSAGE_BYTES,
	PLUGIN_ROOM_MESSAGES_PER_MINUTE,
	PLUGIN_ROOM_TTL_MS,
} from "@reelvault/sdk/common/plugin-runtime-limits";
import type { PluginRoomMessage } from "@reelvault/sdk/plugin";

import { DomainError } from "@/utils/errors/domain.errors";

import { closePluginRooms, createPluginRooms } from "./plugin.rooms";

const PLUGIN_ID = "org.reelvault.test-rooms";
const FIXED_NOW = 1_700_000_000_000;
const FIXED_TIMESTAMP = "2023-11-14T22:13:20.000Z";

interface Delivery {
	readonly userId: string;
	readonly type: string;
	readonly payload: PluginRoomMessage;
}

interface Dispatch {
	readonly userIds: readonly string[];
	readonly type: string;
	readonly payloadJson: string;
}

function fixture(gate: () => void = () => undefined) {
	let clock = FIXED_NOW;
	const deliveries: Delivery[] = [];
	const dispatches: Dispatch[] = [];
	const onlineUsers = new Set<string>();
	let gateCalls = 0;
	const rooms = createPluginRooms(PLUGIN_ID, {
		sendToUsers: (userIds, type, payloadJson) => {
			// The room hands over its member iterator; materialize once for the
			// recorded assertion and the deliveries.
			const members = [...userIds];
			dispatches.push({ userIds: members, type, payloadJson });
			const payload = JSON.parse(payloadJson) as PluginRoomMessage;
			for (const userId of members) deliveries.push({ userId, type, payload });
		},
		isUserOnline: (userId) => onlineUsers.has(userId),
		now: () => clock,
		gate: () => {
			gateCalls++;
			gate();
		},
	});

	return {
		rooms,
		deliveries,
		dispatches,
		onlineUsers,
		gateCalls: () => gateCalls,
		advance: (ms: number) => {
			clock += ms;
		},
	};
}

beforeEach(() => {
	closePluginRooms(PLUGIN_ID);
});

afterEach(() => {
	closePluginRooms(PLUGIN_ID);
});

describe("plugin room delivery", () => {
	test("send delivers the fixed room event to every current member and no one else", () => {
		const { rooms, deliveries } = fixture();
		const room = rooms.open("watch-1");
		room.addMember({ userId: "user-1", profileId: "profile-1" });
		room.addMember({ userId: "user-2" });
		room.removeMember("user-2");

		room.send("play", { position: 12 });

		expect(deliveries).toEqual([
			{
				userId: "user-1",
				type: "plugin:org.reelvault.test-rooms:room",
				payload: { roomId: "watch-1", type: "play", data: { position: 12 } },
			},
		]);
	});

	test("send hands one serialized payload to the fan-out for every member", () => {
		const { rooms, deliveries, dispatches } = fixture();
		const room = rooms.open("watch-1");
		room.addMember({ userId: "user-1" });
		room.addMember({ userId: "user-2" });

		room.send("play", { position: 12 });

		expect(dispatches).toEqual([
			{
				userIds: ["user-1", "user-2"],
				type: "plugin:org.reelvault.test-rooms:room",
				payloadJson: '{"roomId":"watch-1","type":"play","data":{"position":12}}',
			},
		]);
		expect(deliveries.map((delivery) => delivery.userId)).toEqual(["user-1", "user-2"]);
	});

	test("send refuses data JSON.stringify omits instead of delivering it", () => {
		const { rooms, deliveries, dispatches } = fixture();
		const room = rooms.open("watch-1");
		room.addMember({ userId: "user-1" });

		expect(() => room.send("play", undefined)).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.room.invalid_message" }),
		);
		expect(deliveries).toEqual([]);
		expect(dispatches).toEqual([]);
	});

	test("members reports profile, joined timestamp and live presence", () => {
		const { rooms, onlineUsers } = fixture();
		const room = rooms.open("watch-1");
		room.addMember({ userId: "user-1", profileId: "profile-1" });
		room.addMember({ userId: "user-2" });
		onlineUsers.add("user-1");

		expect(room.members()).toEqual([
			{ userId: "user-1", profileId: "profile-1", joinedAt: FIXED_TIMESTAMP, online: true },
			{ userId: "user-2", joinedAt: FIXED_TIMESTAMP, online: false },
		]);
	});

	test("open is idempotent for equal options and conflicts for different options", () => {
		const { rooms } = fixture();
		const first = rooms.open("watch-1", { maxMembers: 2, metadata: { a: 1, b: 2 } });
		expect(rooms.open("watch-1", { maxMembers: 2, metadata: { b: 2, a: 1 } })).toBe(first);
		expect(() => rooms.open("watch-1", { maxMembers: 4 })).toThrow(
			expect.objectContaining({ category: "conflict", code: "plugin.room.options_conflict" }),
		);
	});
});

describe("plugin room limits", () => {
	test("rooms are bound to 64 per plugin", () => {
		const { rooms } = fixture();
		for (let index = 0; index < 64; index++) rooms.open(`room-${index}`);

		expect(rooms.list()).toHaveLength(64);
		expect(() => rooms.open("room-64")).toThrow(expect.objectContaining({ category: "validation", code: "plugin.room.limit_reached" }));
	});

	test("a room holds at most its member limit", () => {
		const { rooms } = fixture();
		const room = rooms.open("watch-1");
		for (let index = 0; index < PLUGIN_ROOM_MAX_MEMBERS; index++) room.addMember({ userId: `user-${index}` });

		expect(room.members()).toHaveLength(64);
		expect(() => room.addMember({ userId: "extra" })).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.room.member_limit" }),
		);
	});

	test("a room's own maxMembers option tightens the member limit", () => {
		const { rooms } = fixture();
		const room = rooms.open("watch-1", { maxMembers: 2 });
		room.addMember({ userId: "user-1" });
		room.addMember({ userId: "user-2" });

		expect(() => room.addMember({ userId: "user-3" })).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.room.member_limit" }),
		);
	});

	test("oversized room messages are refused before fan-out", () => {
		const { rooms, deliveries } = fixture();
		const room = rooms.open("watch-1");
		room.addMember({ userId: "user-1" });

		expect(() => room.send("blob", "x".repeat(PLUGIN_ROOM_MAX_MESSAGE_BYTES))).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.room.message_too_large" }),
		);
		expect(deliveries).toEqual([]);

		room.send("blob", "x".repeat(PLUGIN_ROOM_MAX_MESSAGE_BYTES - 2));

		expect(deliveries).toHaveLength(1);
	});

	test("weighs a multibyte room header in bytes, not characters", () => {
		const { rooms, deliveries } = fixture();
		const room = rooms.open("pokój-😀");
		room.addMember({ userId: "user-1" });

		// The limit bounds the serialized `data` value (quotes included), so a
		// max-2 character string sits exactly at it and one more is refused. A
		// header weighed by character count would refuse the first send too.
		room.send("wiadomość-😀", "x".repeat(PLUGIN_ROOM_MAX_MESSAGE_BYTES - 2));

		expect(() => room.send("wiadomość-😀", "x".repeat(PLUGIN_ROOM_MAX_MESSAGE_BYTES))).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.room.message_too_large" }),
		);
		expect(deliveries).toHaveLength(1);
	});

	test("re-measures the header when the message type changes", () => {
		const { rooms, deliveries } = fixture();
		const room = rooms.open("watch-1");
		room.addMember({ userId: "user-1" });
		const fits = "x".repeat(PLUGIN_ROOM_MAX_MESSAGE_BYTES - 2);

		// A short type memoizes a small header weight...
		room.send("t", fits);
		// ...a long type must not be judged by it (it would wrongly refuse)...
		room.send("a-considerably-longer-message-type", fits);
		// ...and switching back must not reuse the long weight (it would
		// wrongly accept an oversized payload).
		expect(() => room.send("t", "x".repeat(PLUGIN_ROOM_MAX_MESSAGE_BYTES))).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.room.message_too_large" }),
		);

		expect(deliveries).toHaveLength(2);
	});

	test("finds the header separator even when the type contains its text", () => {
		const { rooms, deliveries } = fixture();
		const room = rooms.open("watch-1");
		room.addMember({ userId: "user-1" });

		// Quotes inside the type are escaped by JSON.stringify, so the first
		// unescaped separator is still the header's: a max-2 payload fits...
		room.send('x","data":y', "x".repeat(PLUGIN_ROOM_MAX_MESSAGE_BYTES - 2));
		expect(deliveries).toHaveLength(1);

		// ...and one more character is still refused.
		expect(() => room.send('x","data":y', "x".repeat(PLUGIN_ROOM_MAX_MESSAGE_BYTES))).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.room.message_too_large" }),
		);
	});

	test("bounds only the data when a nested key repeats the separator", () => {
		const { rooms, deliveries } = fixture();
		const room = rooms.open("watch-1");
		room.addMember({ userId: "user-1" });

		// The serialized payload carries the separator a second time after the
		// header; measuring from the last one would shrink the data and accept
		// an oversized message.
		expect(() => room.send("sync", { pad: "x".repeat(PLUGIN_ROOM_MAX_MESSAGE_BYTES), data: 2 })).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.room.message_too_large" }),
		);
		expect(deliveries).toHaveLength(0);
	});

	test("a room is limited to 120 messages per minute and recovers in the next window", () => {
		const { rooms, deliveries, advance } = fixture();
		const room = rooms.open("watch-1");
		room.addMember({ userId: "user-1" });
		for (let index = 0; index < PLUGIN_ROOM_MESSAGES_PER_MINUTE; index++) room.send("tick", index);

		expect(deliveries).toHaveLength(120);
		expect(() => room.send("tick", 120)).toThrow(
			expect.objectContaining({ category: "too_many_requests", code: "plugin.room.rate_limited" }),
		);
		expect(deliveries).toHaveLength(120);

		advance(60_000);
		room.send("tick", 121);

		expect(deliveries).toHaveLength(121);
	});
});

describe("plugin room lifecycle", () => {
	test("expired rooms are dropped on the next access", () => {
		const { rooms, advance } = fixture();
		const room = rooms.open("watch-1");
		room.addMember({ userId: "user-1" });
		advance(PLUGIN_ROOM_TTL_MS - 1);
		room.send("heartbeat", null);
		expect(rooms.get("watch-1")).toBe(room);

		advance(PLUGIN_ROOM_TTL_MS);

		expect(rooms.get("watch-1")).toBeUndefined();
		expect(rooms.list()).toEqual([]);
		expect(() => room.send("heartbeat", null)).toThrow(expect.objectContaining({ category: "not_found", code: "plugin.room_closed" }));
	});

	test("close and plugin cleanup remove rooms", () => {
		const { rooms } = fixture();
		const first = rooms.open("watch-1");
		rooms.open("watch-2");
		first.close("finished");

		expect(rooms.get("watch-1")).toBeUndefined();
		expect(rooms.list().map((room) => room.id)).toEqual(["watch-2"]);
		expect(closePluginRooms(PLUGIN_ID)).toBe(1);
		expect(rooms.list()).toEqual([]);
	});

	test("the capability gate runs before every room operation", () => {
		const denied = new DomainError("validation", "The plugin capability was not granted", {
			code: "plugin.capability_not_granted",
			params: { capability: "realtimeRooms" },
		});
		let refuse = false;
		const { rooms, deliveries, gateCalls } = fixture(() => {
			if (refuse) throw denied;
		});
		const room = rooms.open("watch-1");
		refuse = true;

		const expected = expect.objectContaining({ category: "validation", code: "plugin.capability_not_granted" });
		expect(() => room.addMember({ userId: "user-1" })).toThrow(expected);
		expect(() => room.members()).toThrow(expected);
		expect(() => room.send("play", null)).toThrow(expected);
		expect(deliveries).toEqual([]);
		expect(gateCalls()).toBe(4);
	});
});
