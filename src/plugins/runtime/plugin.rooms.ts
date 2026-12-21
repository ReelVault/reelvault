import {
	PLUGIN_ROOM_MAX_MEMBERS,
	PLUGIN_ROOM_MAX_MESSAGE_BYTES,
	PLUGIN_ROOM_MAX_PER_PLUGIN,
	PLUGIN_ROOM_MESSAGES_PER_MINUTE,
	PLUGIN_ROOM_TTL_MS,
} from "@reelvault/sdk/common/plugin-runtime-limits";
import type { PluginRealtimeRooms, PluginRoom, PluginRoomMember, PluginRoomOptions } from "@reelvault/sdk/plugin";

import { realtimeService } from "@/modules/realtime/realtime.service";
import { DomainError } from "@/utils/errors/domain.errors";

const RATE_WINDOW_MS = 60 * 1000;
/** Structural separator JSON.stringify writes between the room header fields and `data`. */
const DATA_SEPARATOR = ',"data":';

/** The one realtime event type a plugin room may use. */
type RoomEventType = `plugin:${string}:room`;

interface RoomMemberRecord {
	readonly userId: string;
	readonly profileId?: string | undefined;
	readonly joinedAt: number;
}

interface RoomState {
	readonly members: Map<string, RoomMemberRecord>;
	lastActiveAt: number;
	windowStart: number;
	windowCount: number;
}

interface RoomEntry {
	readonly id: string;
	readonly optionsKey: string;
	readonly maxMembers: number;
	readonly state: RoomState;
	readonly api: PluginRoom;
}

/**
 * Injected seams. Production uses the realtime service and wall clock; tests
 * pass recorders and a pinned clock. `gate` reuses the host capability check.
 */
export interface PluginRoomDeps {
	/**
	 * Receives every member plus the once-serialized payload, so fan-out stamps
	 * one shared sequence. The iterable is the room's live member view: consume
	 * it synchronously, do not retain it.
	 */
	readonly sendToUsers?: (userIds: Iterable<string>, type: RoomEventType, payloadJson: string) => void;
	readonly isUserOnline?: (userId: string) => boolean;
	readonly now?: () => number;
	readonly gate?: () => void;
}

/** Rooms are keyed by plugin id, so a plugin cannot reach another plugin's rooms. */
const roomsByPlugin = new Map<string, Map<string, RoomEntry>>();

function defaultSendToUsers(userIds: Iterable<string>, type: RoomEventType, payloadJson: string): void {
	realtimeService.sendSerializedToUsers(userIds, type, payloadJson);
}

function defaultIsUserOnline(userId: string): boolean {
	return realtimeService.isUserOnline(userId);
}

/** Stable comparison for idempotent `open`, independent of metadata key order. */
function optionsKeyOf(options: PluginRoomOptions | undefined): string {
	const metadata = Object.entries(options?.metadata ?? {}).toSorted(([left], [right]) => left.localeCompare(right));
	try {
		return JSON.stringify([options?.maxMembers ?? null, metadata]);
	} catch (error) {
		throw new DomainError("validation", "Plugin room metadata must be JSON-serializable", {
			cause: error,
			code: "plugin.room.invalid_options",
		});
	}
}

function noop(): void {
	// No capability gate in direct registry use (tests).
}

function purgeExpired(rooms: Map<string, RoomEntry>, now: number): void {
	for (const [id, room] of rooms) {
		if (now - room.state.lastActiveAt < PLUGIN_ROOM_TTL_MS) continue;
		rooms.delete(id);
	}
}

function findRoom(pluginId: string, id: string, now: number): RoomEntry | undefined {
	const rooms = roomsByPlugin.get(pluginId);
	if (!rooms) return undefined;
	purgeExpired(rooms, now);

	return rooms.get(id);
}

function closePluginRoom(pluginId: string, id: string): boolean {
	const rooms = roomsByPlugin.get(pluginId);
	if (!rooms?.delete(id)) return false;
	if (rooms.size === 0) roomsByPlugin.delete(pluginId);

	return true;
}

/** Drops every room owned by a plugin. Called from scope cleanup on unload. */
export function closePluginRooms(pluginId: string): number {
	const rooms = roomsByPlugin.get(pluginId);
	if (!rooms) return 0;
	const count = rooms.size;
	rooms.clear();
	roomsByPlugin.delete(pluginId);

	return count;
}

function createRoomApi(pluginId: string, id: string, state: RoomState, maxMembers: number, deps: Required<PluginRoomDeps>): PluginRoom {
	const type: RoomEventType = `plugin:${pluginId}:room`;
	// The header prefix depends only on the room id and the message type, and a
	// room repeats its type: memoize its byte weight instead of re-serializing
	// and re-measuring it on every send. One entry is the whole cache.
	let lastPrefixType: string | null = null;
	let lastPrefixBytes = 0;
	const assertOpen = (): void => {
		if (findRoom(pluginId, id, deps.now())) return;

		throw new DomainError("not_found", `Plugin room '${id}' is not open`, {
			code: "plugin.room_closed",
			params: { pluginId, roomId: id },
		});
	};

	return {
		id,
		addMember: (member) => {
			deps.gate();
			assertOpen();
			const now = deps.now();
			state.lastActiveAt = now;
			if (!member.userId.trim()) {
				throw new DomainError("validation", "A room member needs a user id", { code: "plugin.room_user_required" });
			}
			if (state.members.has(member.userId)) return;
			if (state.members.size >= maxMembers) {
				throw new DomainError("validation", `Plugin room '${id}' is full`, {
					code: "plugin.room.member_limit",
					params: { roomId: id, limit: maxMembers },
				});
			}
			state.members.set(member.userId, {
				userId: member.userId,
				...(member.profileId === undefined ? {} : { profileId: member.profileId }),
				joinedAt: now,
			});
		},
		removeMember: (userId) => {
			deps.gate();
			assertOpen();
			state.lastActiveAt = deps.now();
			state.members.delete(userId);
		},
		members: () => {
			deps.gate();
			assertOpen();
			state.lastActiveAt = deps.now();
			const result: PluginRoomMember[] = [];
			for (const member of state.members.values()) {
				result.push({
					userId: member.userId,
					...(member.profileId === undefined ? {} : { profileId: member.profileId }),
					joinedAt: new Date(member.joinedAt).toISOString(),
					online: deps.isUserOnline(member.userId),
				});
			}

			return result;
		},
		send: (messageType, data) => {
			deps.gate();
			assertOpen();
			const now = deps.now();
			state.lastActiveAt = now;
			// Serialize the whole room message once. The header prefix bounds the
			// `data` slice inside it, so the size check reuses this one
			// serialization instead of stringifying data again.
			let payloadJson: string;
			try {
				payloadJson = JSON.stringify({ roomId: id, type: messageType, data });
			} catch (error) {
				throw new DomainError("validation", "Plugin room message must be JSON-serializable", {
					cause: error,
					code: "plugin.room.invalid_message",
				});
			}
			// `data` omitted by JSON.stringify (undefined/function/symbol, or a
			// toJSON returning one) leaves no separator. A JSON string value
			// escapes its quotes, so an unescaped `,"data":` is always structural.
			const separatorAt = payloadJson.indexOf(DATA_SEPARATOR);
			if (separatorAt === -1) {
				throw new DomainError("validation", "Plugin room message must be JSON-serializable", {
					code: "plugin.room.invalid_message",
				});
			}
			if (messageType !== lastPrefixType) {
				lastPrefixType = messageType;
				lastPrefixBytes = Buffer.byteLength(payloadJson.slice(0, separatorAt + DATA_SEPARATOR.length), "utf8");
			}
			const dataBytes = Buffer.byteLength(payloadJson, "utf8") - lastPrefixBytes - 1;
			if (dataBytes > PLUGIN_ROOM_MAX_MESSAGE_BYTES) {
				throw new DomainError("validation", "Plugin room message exceeds the size limit", {
					code: "plugin.room.message_too_large",
					params: { limit: PLUGIN_ROOM_MAX_MESSAGE_BYTES },
				});
			}
			if (now - state.windowStart >= RATE_WINDOW_MS) {
				state.windowStart = now;
				state.windowCount = 0;
			}
			if (state.windowCount >= PLUGIN_ROOM_MESSAGES_PER_MINUTE) {
				throw new DomainError("too_many_requests", "Plugin room message rate limit reached", {
					code: "plugin.room.rate_limited",
					params: { limit: PLUGIN_ROOM_MESSAGES_PER_MINUTE },
				});
			}
			state.windowCount++;
			if (state.members.size > 0) deps.sendToUsers(state.members.keys(), type, payloadJson);
		},
		close: (_reason) => {
			deps.gate();
			assertOpen();
			closePluginRoom(pluginId, id);
		},
	};
}

/**
 * Creates the in-memory room capability for one plugin. Open is idempotent per
 * id; conflicting options raise a stable conflict. Nothing is persisted —
 * durable room state belongs in plugin storage.
 */
export function createPluginRooms(pluginId: string, deps: PluginRoomDeps = {}): PluginRealtimeRooms {
	const resolved: Required<PluginRoomDeps> = {
		sendToUsers: deps.sendToUsers ?? defaultSendToUsers,
		isUserOnline: deps.isUserOnline ?? defaultIsUserOnline,
		now: deps.now ?? Date.now,
		gate: deps.gate ?? noop,
	};

	return {
		open: (id, options) => {
			resolved.gate();
			if (!id.trim()) {
				throw new DomainError("validation", "A room needs a non-empty id", { code: "plugin.room_id_required" });
			}
			const maxMembers = options?.maxMembers ?? PLUGIN_ROOM_MAX_MEMBERS;
			if (!Number.isInteger(maxMembers) || maxMembers < 1 || maxMembers > PLUGIN_ROOM_MAX_MEMBERS) {
				throw new DomainError("validation", `A room allows 1..${PLUGIN_ROOM_MAX_MEMBERS} members`, {
					code: "plugin.room.max_members_invalid",
					params: { maxMembers },
				});
			}
			const optionsKey = optionsKeyOf(options);
			const now = resolved.now();
			let rooms = roomsByPlugin.get(pluginId);
			if (!rooms) {
				rooms = new Map();
				roomsByPlugin.set(pluginId, rooms);
			}
			purgeExpired(rooms, now);
			const existing = rooms.get(id);
			if (existing) {
				if (existing.optionsKey !== optionsKey) {
					throw new DomainError("conflict", `Plugin room '${id}' is open with different options`, {
						code: "plugin.room.options_conflict",
						params: { roomId: id },
					});
				}

				return existing.api;
			}
			if (rooms.size >= PLUGIN_ROOM_MAX_PER_PLUGIN) {
				throw new DomainError("validation", "Plugin room limit reached", {
					code: "plugin.room.limit_reached",
					params: { pluginId, limit: PLUGIN_ROOM_MAX_PER_PLUGIN },
				});
			}
			const state: RoomState = { members: new Map(), lastActiveAt: now, windowStart: now, windowCount: 0 };
			const api = createRoomApi(pluginId, id, state, maxMembers, resolved);
			rooms.set(id, { id, optionsKey, maxMembers, state, api });

			return api;
		},
		get: (id) => {
			resolved.gate();

			return findRoom(pluginId, id, resolved.now())?.api;
		},
		list: () => {
			resolved.gate();
			const rooms = roomsByPlugin.get(pluginId);
			if (!rooms) return [];
			purgeExpired(rooms, resolved.now());

			return [...rooms.values()].map((room) => room.api);
		},
	};
}
