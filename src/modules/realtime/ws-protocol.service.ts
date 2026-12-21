import { type PlaybackCommand, PlaybackCommandSchema } from "@reelvault/sdk/common";
import { Value } from "@sinclair/typebox/value";

import { env } from "@/config/env.config";
import { streamingManager } from "@/modules/streaming/runtime/streaming.manager";
import { assertActiveStreamAccess } from "@/modules/streaming/sessions/stream-access.guard";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { InMemoryRateLimiter } from "@/utils/cache/in-memory.limiter";
import { DomainError } from "@/utils/errors/domain.errors";
import { isProfileLocked } from "@/utils/profiles/profile-unlock.utils";
import { safeParseJson } from "@/utils/text/json.utils";
import { isRecord } from "@/utils/types/type.utils";

import { REALTIME_MAX_INBOUND_BYTES } from "./realtime.constants";
import { realtimeService } from "./realtime.service";
import type { RealtimeSocket } from "./realtime.types";

/** Minimal socket surface the protocol needs — satisfied by Elysia's WS wrapper. */
export interface ProtocolSocket {
	readonly raw: RealtimeSocket;
	send(data: string): unknown;
	close(code: number, reason: string): void;
}

interface WebSocketClientState {
	connectionId: string;
	profileId: string | null;
	/** A read-only integration key may watch events but never command a playback session. */
	readOnly: boolean;
}

/**
 * Elysia constructs a fresh `ElysiaWS` wrapper for every event (`open`,
 * `message`, `close`), so the wrapper is useless as a per-connection key.
 * `ws.raw` is the stable Bun socket — keying by anything else silently breaks
 * `touch()` (the stale sweep then reaps live connections) and command dispatch.
 */
const clientStates = new WeakMap<object, WebSocketClientState>();

/**
 * Open handlers run without Elysia awaiting them, so a frame can arrive while
 * the handshake (profile policy read) is still resolving. Frames wait on the
 * pending open instead of being dropped: clients send their first
 * subscribe_session right after the transport opens and never retry it.
 */
const pendingOpens = new WeakMap<object, Promise<void>>();

/** Inbound frames are tiny control messages (ping/subscribe/command); anything
 * bigger is hostile or broken — drop before parsing. The bound is in bytes like
 * the transport's `maxPayloadLength` (see REALTIME_MAX_INBOUND_BYTES): a UTF-16
 * length is never larger than the UTF-8 byte length, so a character check would
 * accept multibyte frames the transport already kills with 1009. */
const WS_MAX_INBOUND_BYTES = REALTIME_MAX_INBOUND_BYTES;
/** Inbound frames per connection per window; playback commands also go through
 * the HTTP limiter, this only stops a runaway socket from burning the loop. */
const WS_MESSAGE_LIMIT = 240;
const WS_MESSAGE_WINDOW_MS = 10_000;
const wsMessageLimiter = new InMemoryRateLimiter();

type SessionAccess = NonNullable<ReturnType<typeof streamingManager.getSessionAccess>>;

async function checkPlaybackSessionOwnership(
	sessionId: string,
	connectedProfileId: string | null | undefined,
	userId?: string,
): Promise<{ allowed: boolean; access?: SessionAccess }> {
	const access = streamingManager.getSessionAccess(sessionId);
	if (!access) return { allowed: false };

	if (typeof connectedProfileId === "string" && access.profileId === connectedProfileId) {
		return { allowed: true, access };
	}

	if (userId) {
		const sessionProfile = await profilesRepository.findByPrimaryIdCached(access.profileId);
		if (sessionProfile?.userId === userId) {
			// Account ownership is not enough for a PIN-protected profile: only a
			// connection already unlocked for that exact profile may control it.
			if (sessionProfile.pin) return { allowed: false, access };

			return { allowed: true, access };
		}
	}

	return { allowed: false, access };
}

/**
 * WebSocket wire protocol for realtime events: inbound frame parsing, liveness
 * tracking, per-connection rate limiting, playback-session authorization and
 * response framing. Routes only bind this to Elysia's socket events.
 */
export const wsProtocol = {
	/**
	 * Validates a profile requested via the WS upgrade query string. Browsers
	 * cannot set headers on a WebSocket upgrade, so the profile may arrive as a
	 * query param instead of the cookie/header authMiddleware verifies — it gets
	 * the same ownership check here, otherwise any signed-in client could receive
	 * another user's profile-scoped events.
	 */
	async assertHandshakeProfile(
		userId: string,
		queryProfileId: string,
		unlockToken: string | undefined,
		sessionId: string | undefined,
	): Promise<void> {
		const requested = await profilesRepository.findByPrimaryIdCached(queryProfileId);
		if (!requested || requested.userId !== userId) {
			throw new DomainError("forbidden", "Profile does not belong to the current user", { code: "profile.not_owned" });
		}

		// A PIN-protected profile must not be reachable by passing profileId as a
		// query param: the signed unlock cookie proves the PIN was entered, exactly
		// like authMiddleware for HTTP requests.
		if (isProfileLocked(requested, unlockToken, env.BETTER_AUTH_SECRET, sessionId)) {
			throw new DomainError("forbidden", "Profile is locked", { code: "auth.profile_locked" });
		}
	},

	onOpen(
		ws: ProtocolSocket,
		input: {
			userId: string;
			profileId: string | null;
			sessionId: string | null;
			apiKeyId?: string | null | undefined;
			readOnly?: boolean | undefined;
			isAdmin?: boolean | undefined;
			compact?: boolean | undefined;
			since?: number | undefined;
			scope?: string | undefined;
		},
	): void {
		const connectionId = crypto.randomUUID();

		clientStates.set(ws.raw, { connectionId, profileId: input.profileId, readOnly: input.readOnly === true });

		const registered = realtimeService.register({
			connectionId,
			userId: input.userId,
			profileId: input.profileId,
			// The auth session ID is stored here for reference but playback commands
			// are delivered via the HLS session ID registered through subscribe_session.
			sessionId: input.sessionId,
			apiKeyId: input.apiKeyId ?? null,
			isAdmin: input.isAdmin,
			compact: input.compact,
			socket: ws.raw,
			...(typeof input.since === "number" ? { resync: { since: input.since, scope: input.scope } } : {}),
		});

		// `register` already closed a refused socket; drop the protocol state so
		// frames arriving before the close lands are not handled for a connection
		// that never entered the registry.
		if (!registered) clientStates.delete(ws.raw);
	},

	/**
	 * Marks a socket whose async open handler is still running. `onMessage`
	 * waits for it, so a frame sent during the handshake is handled once the
	 * connection is registered rather than silently discarded.
	 */
	trackPendingOpen(ws: ProtocolSocket, pending: Promise<void>): void {
		pendingOpens.set(ws.raw, pending);
	},

	async onMessage(ws: ProtocolSocket, message: unknown, userId: string | undefined): Promise<void> {
		const pending = pendingOpens.get(ws.raw);
		if (pending) {
			await pending;
			pendingOpens.delete(ws.raw);
		}
		const wsState = clientStates.get(ws.raw);
		// Any inbound frame proves the peer is alive. Refresh liveness before
		// handling so idle-but-healthy sockets are not reaped as stale.
		if (wsState) realtimeService.touch(wsState.connectionId);

		// Every frame, ping included, is size-checked before it is parsed or answered.
		if (typeof message === "string" && Buffer.byteLength(message, "utf8") > WS_MAX_INBOUND_BYTES) return;

		const msg = parseFrame(message);
		if (!msg || typeof msg.type !== "string") return;
		if (!wsState) return;

		const connectionId = wsState.connectionId;
		if (!wsMessageLimiter.consume(connectionId, WS_MESSAGE_LIMIT, WS_MESSAGE_WINDOW_MS).allowed) {
			ws.close(1008, "Message rate limit exceeded");

			return;
		}

		if (msg.type === "ping") {
			sendPong(ws);

			return;
		}

		if (msg.type === "subscribe_session" && typeof msg.sessionId === "string") {
			await handleSubscribe(ws, connectionId, msg.sessionId, wsState.profileId, userId);

			return;
		}

		if (msg.type === "unsubscribe_session" && typeof msg.sessionId === "string") {
			realtimeService.unsubscribeFromPlaybackSession(connectionId, msg.sessionId);

			return;
		}

		if (msg.type === "playback_command" && typeof msg.sessionId === "string" && Value.Check(PlaybackCommandSchema, msg.command)) {
			await dispatchPlaybackCommand(ws, { sessionId: msg.sessionId, command: msg.command, requestId: msg.requestId }, wsState, userId);
		}
	},

	onClose(ws: ProtocolSocket): void {
		pendingOpens.delete(ws.raw);
		const wsState = clientStates.get(ws.raw);
		if (wsState) {
			// Free the rate-limit bucket with the connection: connection churn
			// must not fill the limiter to its cap and pool live clients into
			// the shared overflow bucket.
			wsMessageLimiter.reset(wsState.connectionId);
			realtimeService.unregister(wsState.connectionId);
			clientStates.delete(ws.raw);
		}
	},
};

type InboundFrame = Record<string, unknown>;

function parseFrame(message: unknown): InboundFrame | null {
	// The bare string is a legacy ping encoding; normalize it so every ping takes
	// the same size-checked, rate-limited path as the JSON frame.
	if (message === "ping") return { type: "ping" };

	if (typeof message === "string") {
		const parsed = safeParseJson(message);

		return isRecord(parsed) ? parsed : null;
	}

	return isRecord(message) ? message : null;
}

// Single-entry memo for the pong frame: app pings burst within one millisecond,
// so they reuse the last timestamp/serialization instead of rebuilding both.
let lastPongAt = Number.NaN;
let lastPongFrame = "";

function sendPong(ws: ProtocolSocket): void {
	const now = Date.now();
	if (now !== lastPongAt) {
		lastPongAt = now;
		lastPongFrame = JSON.stringify({ type: "pong", occurredAt: new Date(now).toISOString() });
	}
	ws.send(lastPongFrame);
}

function sendJson(ws: ProtocolSocket, payload: Record<string, unknown>): void {
	ws.send(JSON.stringify(payload));
}

async function handleSubscribe(
	ws: ProtocolSocket,
	connectionId: string,
	sessionId: string,
	connectedProfileId: string | null,
	userId: string | undefined,
): Promise<void> {
	const { allowed, access } = await checkPlaybackSessionOwnership(sessionId, connectedProfileId, userId);
	if (!(allowed && access)) {
		sendJson(ws, { type: "session:subscribe:denied", sessionId });

		return;
	}

	// Keep the connection's registered profile immutable — the registry
	// indexes connections by it, so mutating wsState only made
	// `sendToProfile` miss this connection. Cross-profile ownership is
	// already granted through the userId branch above.
	const subscribed = realtimeService.subscribeToPlaybackSession(connectionId, sessionId);
	if (!subscribed) {
		sendJson(ws, { type: "session:subscribe:denied", sessionId, reason: "limit_reached" });

		return;
	}

	sendJson(ws, { type: "session:subscribe:confirmed", sessionId });
}

async function dispatchPlaybackCommand(
	ws: ProtocolSocket,
	frame: { sessionId: string; command: PlaybackCommand; requestId: unknown },
	state: WebSocketClientState,
	userId: string | undefined,
): Promise<void> {
	const requestId = typeof frame.requestId === "string" ? frame.requestId : undefined;
	if (state.readOnly) {
		// The HTTP command route refuses a read-only key; the socket must refuse it the same way.
		sendJson(ws, { type: "playback_command_error", sessionId: frame.sessionId, error: "forbidden", ...(requestId ? { requestId } : {}) });

		return;
	}

	await handlePlaybackCommand(ws, frame.sessionId, frame.command, { requestId, connectedProfileId: state.profileId, userId });
}

async function handlePlaybackCommand(
	ws: ProtocolSocket,
	sessionId: string,
	command: PlaybackCommand,
	context: { requestId: string | undefined; connectedProfileId: string | null; userId: string | undefined },
): Promise<void> {
	const { requestId, connectedProfileId, userId } = context;
	const { allowed, access } = await checkPlaybackSessionOwnership(sessionId, connectedProfileId, userId);
	if (!(allowed && access)) {
		const error = access ? "forbidden" : "not_found";
		sendJson(ws, { type: "playback_command_error", sessionId, error, ...(requestId ? { requestId } : {}) });

		return;
	}

	// Plugin access policies (e.g. parental control) gate the HTTP command
	// route — the WS channel must not be a bypass (audit 2026-09-15).
	try {
		await assertActiveStreamAccess({ userId, profileId: access.profileId, mediaFileId: access.mediaFileId });
	} catch {
		sendJson(ws, { type: "playback_command_error", sessionId, error: "forbidden", ...(requestId ? { requestId } : {}) });

		return;
	}

	const delivered = realtimeService.sendPlaybackCommand(sessionId, command, connectedProfileId ?? access.profileId);
	sendJson(ws, {
		type: "playback_command_ack",
		sessionId,
		command: command.type,
		delivered,
		...(requestId ? { requestId } : {}),
	});
}
