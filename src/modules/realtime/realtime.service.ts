import {
	type PlaybackCommand,
	REALTIME_SCHEMA_VERSION,
	type RealtimeEventMessage,
	type RealtimeEventName,
	type RealtimePayload,
} from "@reelvault/sdk/common";
import { usersRepository } from "@/repositories/users.repository";
import { createLogger } from "@/utils/logger.utils";
import { RecurringTimer } from "@/utils/recurring-timer.utils";
import { ClientConnection } from "./connection/client.connection";
import { ConnectionRegistry } from "./connection/connection.registry";
import {
	CLIENT_STALE_TIMEOUT_MS,
	MAX_REALTIME_CONNECTIONS,
	MAX_REALTIME_CONNECTIONS_PER_USER,
	RESYNC_BUFFER_MAX_AGE_MS,
	RESYNC_BUFFER_MAX_EVENTS,
	STALE_SWEEP_INTERVAL_MS,
	WS_CLOSE_POLICY_VIOLATION,
	WS_CLOSE_TRY_AGAIN_LATER,
} from "./realtime.constants";
import type { BufferedRealtimeEvent, ClientConnectionInput, RealtimeResyncRequest, RealtimeScope, RealtimeStats } from "./realtime.types";

export class RealtimeService {
	readonly serviceName = "RealtimeService";
	readonly logger = createLogger("RealtimeService");

	private readonly registry = new ConnectionRegistry();
	private readonly startedAt = Date.now();
	private readonly replayBuffer: BufferedRealtimeEvent[] = [];
	private readonly now: () => number;
	private seq = 0;
	private totalMessagesSent = 0;
	private sweepTimer: RecurringTimer | null = null;

	/** `now` is a seam for the bounded replay window; production uses the wall clock. */
	constructor(now: () => number = Date.now) {
		this.now = now;
		this.startStaleSweep();
	}

	register(input: ClientConnectionInput): void {
		// A socket over the cap is closed before it enters any index. Rejecting
		// here is cheaper than tracking an unbounded number of connections.
		if (
			this.registry.count() >= MAX_REALTIME_CONNECTIONS ||
			this.registry.findConnectionsByUser(input.userId).length >= MAX_REALTIME_CONNECTIONS_PER_USER
		) {
			this.logger.warn("Realtime connection limit reached", { userId: input.userId });
			input.socket.close?.(WS_CLOSE_TRY_AGAIN_LATER, "Too many realtime connections");

			return;
		}

		const connection = new ClientConnection(input);
		// Set before the socket enters any index: a concurrent fan-out must never
		// deliver an event live that the replay is about to send from the buffer.
		if (input.resync?.since !== undefined) connection.resyncPending = true;
		this.registry.add(connection);
		this.logger.debug("Realtime connection registered", {
			connectionId: input.connectionId,
			userId: input.userId,
			profileId: input.profileId,
			totalConnections: this.registry.count(),
		});
		if (input.resync) this.resync(input.connectionId, input.resync);
	}

	/**
	 * Replays events the connection missed while disconnected. The sequence is
	 * process-wide and strictly increasing, so a cursor from another scope can
	 * be rejected by comparing the claimed scope with the authenticated one.
	 */
	resync(connectionId: string, request: RealtimeResyncRequest): void {
		const connection = this.registry.get(connectionId);
		if (!connection) return;

		const expectedScope = this.primaryScope(connection);
		if (request.scope !== undefined && request.scope !== expectedScope) {
			this.logger.warn("Rejected realtime resync from another scope", {
				connectionId,
				requestedScope: request.scope,
				expectedScope,
			});
			connection.close(WS_CLOSE_POLICY_VIOLATION, "Resync scope rejected");
			this.unregister(connectionId);

			return;
		}

		const currentSeq = this.seq;
		const marker = (type: "resync.complete" | "resync.reset", reason?: "gap"): string =>
			JSON.stringify({
				type,
				version: REALTIME_SCHEMA_VERSION,
				seq: currentSeq,
				...(reason ? { reason } : {}),
				occurredAt: new Date(this.now()).toISOString(),
			});

		if (!Number.isInteger(request.since) || request.since < 0 || request.since > currentSeq || this.isGapTooOld(request.since)) {
			connection.resyncPending = false;
			connection.drainQueuedWhileResyncing();
			this.sendOne(connection, marker("resync.reset", "gap"));

			return;
		}

		connection.resyncPending = true;
		const authorized = this.authorizedScopes(connection);
		// Snapshot: a send handler may emit a new event, which belongs to the live
		// side of the replay boundary, not to the replay itself.
		const snapshotLength = this.replayBuffer.length;
		for (let index = 0; index < snapshotLength; index++) {
			const event = this.replayBuffer[index];
			if (!event || event.seq <= request.since || !authorized.has(event.scope)) continue;
			this.sendOne(connection, event.serialized);
		}

		this.sendOne(connection, marker("resync.complete"));
		this.flushResyncQueue(connection);
	}

	unregister(connectionId: string): void {
		const removed = this.registry.remove(connectionId);
		if (removed) {
			this.logger.debug("Realtime connection unregistered", {
				connectionId,
				totalConnections: this.registry.count(),
			});
		}
	}

	touch(connectionId: string): void {
		const connection = this.registry.get(connectionId);
		connection?.touch();
	}

	subscribeToPlaybackSession(connectionId: string, sessionId: string): boolean {
		const success = this.registry.subscribePlaybackSession(connectionId, sessionId);
		if (success) {
			this.logger.debug("Connection subscribed to playback session", {
				connectionId,
				sessionId,
			});
		}

		return success;
	}

	unsubscribeFromPlaybackSession(connectionId: string, sessionId: string): void {
		this.registry.unsubscribePlaybackSession(connectionId, sessionId);
		this.logger.debug("Connection unsubscribed from playback session", {
			connectionId,
			sessionId,
		});
	}

	dropPlaybackSession(playbackSessionId: string): void {
		this.registry.dropPlaybackSession(playbackSessionId);
	}

	/**
	 * Closes every socket authenticated with the given auth session (revoke /
	 * logout). Without this, a revoked session keeps receiving realtime events and
	 * sending playback commands until the 60 s stale sweep.
	 */
	disconnectAuthSession(sessionId: string, reason = "Session revoked"): number {
		return this.disconnectWhere(this.registry.findConnectionsByAuthSession(sessionId), reason);
	}

	/** Closes every socket of a user (ban, password change), optionally sparing one auth session. */
	disconnectUser(userId: string, exceptSessionId?: string): number {
		const connections = this.registry
			.findConnectionsByUser(userId)
			.filter((conn) => !exceptSessionId || conn.sessionId !== exceptSessionId);

		return this.disconnectWhere(connections, "Session revoked");
	}

	isSubscribedToPlaybackSession(connectionId: string, playbackSessionId: string): boolean {
		return this.registry.isSubscribed(connectionId, playbackSessionId);
	}

	getConnectedCount(): number {
		return this.registry.count();
	}

	sendToUser<E extends RealtimeEventName>(userId: string, type: E, payload: RealtimePayload<E>): void {
		this.sendToConnections(this.registry.findConnectionsByUser(userId), type, payload, `user:${userId}`);
	}

	sendToProfile<E extends RealtimeEventName>(profileId: string, type: E, payload: RealtimePayload<E>): void {
		this.sendToConnections(this.registry.findConnectionsByProfile(profileId), type, payload, `profile:${profileId}`);
	}

	/**
	 * System-level events (rescue state, resource alerts) carry no user data but
	 * are admin-panel material — non-admin connections must not receive them.
	 */
	async sendToAdmins<E extends RealtimeEventName>(type: E, payload: RealtimePayload<E>): Promise<void> {
		if (this.registry.count() === 0) return;

		const connections = [...this.registry.getAll()];
		const adminIds = await usersRepository.findAdminIdsByUserIds(connections.map((connection) => connection.userId));
		const adminConnections = connections.filter((connection) => adminIds.has(connection.userId));

		this.sendToConnections(adminConnections, type, payload, "admin");
	}

	sendToSession<E extends RealtimeEventName>(sessionId: string, type: E, payload: RealtimePayload<E>): void {
		this.sendToConnections(this.registry.findConnectionsBySession(sessionId), type, payload, `session:${sessionId}`);
	}

	broadcast<E extends RealtimeEventName>(type: E, payload: RealtimePayload<E>): void {
		this.sendToConnections([...this.registry.getAll()], type, payload, "global");
	}

	/**
	 * Admin-only fan-out without the DB round-trip `sendToAdmins` needs: the admin
	 * flag is resolved at the handshake. Used for high-frequency worker progress
	 * and completion frames, which non-admin phones/TVs have no use for; a role
	 * change takes effect on the next reconnect.
	 */
	broadcastToAdmins<E extends RealtimeEventName>(type: E, payload: RealtimePayload<E>): void {
		if (this.registry.count() === 0) return;

		const adminConnections = [...this.registry.getAll()].filter((connection) => connection.isAdmin);
		this.sendToConnections(adminConnections, type, payload, "admin");
	}

	sendPlaybackCommand(targetSessionId: string, command: PlaybackCommand, senderProfileId?: string): boolean {
		const connections = this.registry.findConnectionsByPlaybackSession(targetSessionId);
		if (connections.length === 0) return false;

		const message = this.serializeMessage(
			"playback:command",
			{
				sessionId: targetSessionId,
				command,
				senderProfileId,
			},
			`session:${targetSessionId}`,
		);

		return this.dispatch(connections, message) > 0;
	}

	getStats(): RealtimeStats {
		const regStats = this.registry.getStats();

		return {
			...regStats,
			totalMessagesSent: this.totalMessagesSent,
			uptimeMs: Date.now() - this.startedAt,
		};
	}

	shutdown(): void {
		this.sweepTimer?.stop();
		this.sweepTimer = null;

		for (const conn of this.registry.getAll()) {
			conn.close(1001, "Server shutdown");
		}
	}

	private serializeMessage<E extends RealtimeEventName>(type: E, payload: RealtimePayload<E>, scope: RealtimeScope): string {
		const seq = ++this.seq;
		const at = this.now();
		const timestamp = new Date(at).toISOString();
		const event: RealtimeEventMessage = {
			version: REALTIME_SCHEMA_VERSION,
			type,
			seq,
			timestamp,
			data: payload,
			// Legacy aliases keep pre-sequencing clients working during rolling upgrades.
			payload,
			occurredAt: timestamp,
		};
		const serialized = JSON.stringify(event);
		this.replayBuffer.push({ seq, at, scope, serialized });
		this.trimReplayBuffer();

		return serialized;
	}

	private sendToConnections<E extends RealtimeEventName>(
		connections: ClientConnection[],
		type: E,
		payload: RealtimePayload<E>,
		scope: RealtimeScope,
	): void {
		// Record first: an event emitted while nobody is connected is exactly
		// what a later reconnect needs to replay.
		const message = this.serializeMessage(type, payload, scope);
		if (connections.length === 0) return;

		this.dispatch(connections, message);
	}

	private primaryScope(connection: ClientConnection): RealtimeScope {
		return connection.profileId ? `profile:${connection.profileId}` : `user:${connection.userId}`;
	}

	/** Events sent to these scopes are safe to replay to this authenticated connection. */
	private authorizedScopes(connection: ClientConnection): Set<RealtimeScope> {
		const scopes = new Set<RealtimeScope>(["global", `user:${connection.userId}`]);
		if (connection.profileId) scopes.add(`profile:${connection.profileId}`);
		if (connection.sessionId) scopes.add(`session:${connection.sessionId}`);
		if (connection.isAdmin) scopes.add("admin");

		return scopes;
	}

	private isGapTooOld(since: number): boolean {
		const oldest = this.replayBuffer[0]?.seq;
		if (oldest === undefined) return since < this.seq;

		return since < oldest - 1;
	}

	private trimReplayBuffer(): void {
		const cutoff = this.now() - RESYNC_BUFFER_MAX_AGE_MS;
		let oldest = this.replayBuffer[0];
		while (oldest && (this.replayBuffer.length > RESYNC_BUFFER_MAX_EVENTS || oldest.at < cutoff)) {
			this.replayBuffer.shift();
			oldest = this.replayBuffer[0];
		}
	}

	private flushResyncQueue(connection: ClientConnection): void {
		// Sends can emit new events re-entrantly; keep draining so those events
		// are delivered after the replay instead of being dropped or duplicated.
		while (connection.pendingLiveCount > 0) {
			for (const message of connection.drainQueuedWhileResyncing()) this.sendOne(connection, message);
		}
		connection.resyncPending = false;
	}

	private disconnectWhere(connections: ClientConnection[], reason: string): number {
		let closed = 0;
		for (const conn of connections) {
			conn.close(4001, reason);
			this.unregister(conn.connectionId);
			closed++;
		}

		return closed;
	}

	/** Sends to every connection and returns how many messages were delivered. */
	private dispatch(connections: Iterable<ClientConnection>, message: string): number {
		let delivered = 0;
		for (const conn of connections) {
			if (conn.resyncPending) {
				conn.queueWhileResyncing(message);
				continue;
			}
			if (this.sendOne(conn, message)) delivered++;
		}

		return delivered;
	}

	private sendOne(connection: ClientConnection, message: string): boolean {
		const outcome = connection.safeSend(message);
		if (outcome === "delivered") {
			this.totalMessagesSent++;

			return true;
		}

		// A dropped message stays registered: the buffer may drain. Only a closed
		// socket (peer gone, send threw, or the drop threshold was hit) is removed.
		if (outcome === "closed") {
			this.logger.debug("Realtime connection closed during dispatch", { connectionId: connection.connectionId });
			this.unregister(connection.connectionId);
		}

		return false;
	}

	private startStaleSweep(): void {
		this.sweepTimer = new RecurringTimer(
			() => {
				const now = Date.now();
				const heartbeat = JSON.stringify({ type: "ping", occurredAt: new Date(now).toISOString() });
				for (const conn of this.registry.getAll()) {
					const wasStale = now - conn.lastActiveAt > CLIENT_STALE_TIMEOUT_MS;
					// A server heartbeat makes liveness depend on the socket, not on
					// the client implementing an app-level ping. A delivered heartbeat
					// refreshes `lastActiveAt`; a dead peer fails or stays dropped.
					const outcome = conn.safeSend(heartbeat);
					if (outcome === "closed" || (wasStale && outcome === "dropped")) {
						this.logger.debug("Reaping stale realtime client connection", { connectionId: conn.connectionId });
						conn.close(1000, "Stale heartbeat");
						this.unregister(conn.connectionId);
					}
				}
			},
			STALE_SWEEP_INTERVAL_MS,
			(error) => {
				this.logger.error("Stale realtime sweep failed", error);
			},
		);
		this.sweepTimer.start();
	}
}

export const realtimeService = new RealtimeService();
