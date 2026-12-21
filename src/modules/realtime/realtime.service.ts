import { type PlaybackCommand, REALTIME_SCHEMA_VERSION, type RealtimeEventName, type RealtimePayload } from "@reelvault/sdk/common";

import { RecurringTimer } from "@/utils/async/recurring-timer.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import { ClientConnection, type SendOutcome } from "./connection/client.connection";
import { disconnectConnections } from "./connection/connection-close.utils";
import { ConnectionRegistry } from "./connection/connection.registry";
import { legacyBytesForCompact, legacyEnvelope } from "./realtime-legacy.utils";
import {
	CLIENT_STALE_TIMEOUT_MS,
	MAX_REALTIME_CONNECTIONS,
	MAX_REALTIME_CONNECTIONS_PER_USER,
	RESYNC_BUFFER_MAX_AGE_MS,
	RESYNC_BUFFER_MAX_BYTES,
	RESYNC_BUFFER_MAX_EVENTS,
	REVALIDATE_EVERY_SWEEPS,
	STALE_SWEEP_INTERVAL_MS,
	WS_CLOSE_POLICY_VIOLATION,
	WS_CLOSE_TRY_AGAIN_LATER,
} from "./realtime.constants";
import type {
	BufferedRealtimeEvent,
	ClientConnectionInput,
	RealtimeResyncRequest,
	RealtimeScope,
	RealtimeStats,
	RealtimeWireEvent,
} from "./realtime.types";

/** Decides whether an open socket may stay open; supplied by the composition root so this module needs no account data. */
export type ConnectionAuthorizer = (connection: {
	userId: string;
	sessionId: string | null;
	apiKeyId: string | null;
}) => Promise<"ok" | "reauthenticate" | "revoked">;

export class RealtimeService {
	readonly serviceName = "RealtimeService";
	readonly logger = createLogger("RealtimeService");

	private readonly registry = new ConnectionRegistry();
	private readonly startedAt = Date.now();
	private readonly replayBuffer: Array<BufferedRealtimeEvent | undefined> = [];
	/**
	 * Absolute index of the oldest live entry: how many entries were ever
	 * dropped. Entries are addressed by absolute index minus `replayBase`, so
	 * compaction (which moves slots) never invalidates an index a replay
	 * already captured; a dropped entry's slot reads back cleared or negative.
	 */
	private replayDropped = 0;
	/** Absolute index stored at physical index 0; advances to `replayDropped` at each compaction. */
	private replayBase = 0;
	private replayBufferBytes = 0;
	private readonly now: () => number;
	private readonly buildLegacyEnvelope: (wire: RealtimeWireEvent) => string;
	private seq = 0;
	// Single-entry memos for the two pure conversions in `buildWireEvent`:
	// events bursting in the same millisecond (and often with the same type)
	// reuse the last ISO timestamp / quoted type instead of recomputing them.
	// A changed key replaces the entry, so each memo holds exactly one value.
	private lastTimestampAt = Number.NaN;
	private lastTimestamp = "";
	private lastType: RealtimeEventName | null = null;
	private lastTypeJson = "";
	private totalMessagesSent = 0;
	private sweepTimer: RecurringTimer | null = null;
	private authorizer: ConnectionAuthorizer | null = null;
	private sweepTicks = 0;
	private shuttingDown = false;

	/**
	 * `now` is a seam for the bounded replay window; production uses the wall
	 * clock. `buildLegacyEnvelope` is a seam so a test can count legacy builds;
	 * production builds the frame lazily, only for a legacy socket.
	 */
	constructor(now: () => number = Date.now, buildLegacyEnvelope: (wire: RealtimeWireEvent) => string = legacyEnvelope) {
		this.now = now;
		this.buildLegacyEnvelope = buildLegacyEnvelope;
		this.startStaleSweep();
	}

	register(input: ClientConnectionInput): boolean {
		if (this.shuttingDown) input.socket.close?.(1001, "Server shutdown");
		if (this.shuttingDown) return false;
		// A socket over the cap is closed before it enters any index. Rejecting
		// here is cheaper than tracking an unbounded number of connections.
		if (this.registry.count() >= MAX_REALTIME_CONNECTIONS || this.registry.countByUser(input.userId) >= MAX_REALTIME_CONNECTIONS_PER_USER) {
			this.logger.warn("Realtime connection limit reached", { userId: input.userId });
			input.socket.close?.(WS_CLOSE_TRY_AGAIN_LATER, "Too many realtime connections");

			return false;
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

		// A resync from another scope closes and unregisters the connection above,
		// so presence in the registry is the final word on acceptance.
		return this.registry.get(input.connectionId) !== undefined;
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

		if (!Number.isInteger(request.since) || request.since < 0 || request.since > currentSeq || this.isGapTooOld(request.since)) {
			connection.resyncPending = false;
			connection.clearQueuedWhileResyncing();
			this.sendResyncReset(connection, currentSeq);

			return;
		}

		connection.resyncPending = true;
		connection.lastReplayedSeq = request.since;
		const authorized = this.authorizedScopes(connection);
		// Snapshot: a send handler may emit a new event, which belongs to the live
		// side of the replay boundary, not to the replay itself.
		const snapshotHead = this.replayDropped;
		const snapshotLength = this.replayLength();
		// Seqs are stamped in order and trim only drops from the front, so the
		// buffer is seq-nondecreasing (duplicate seqs from a multi-scope fan-out
		// stay adjacent). Lower-bound the first seq > since instead of scanning
		// every skipped entry; the snapshot bound still keeps events emitted
		// during replay on the live side of the boundary. Indexes here are
		// absolute; subtracting the live base addresses the same entry even if
		// a trim during replay compacts the array.
		let low = 0;
		let high = snapshotLength;
		while (low < high) {
			const mid = (low + high) >>> 1;
			const midEvent = this.replayBuffer[snapshotHead + mid - this.replayBase];
			if (!midEvent || midEvent.seq <= request.since) {
				low = mid + 1;
			} else {
				high = mid;
			}
		}
		if (!this.replayBufferedEvents({ connection, authorized, low, snapshotHead, snapshotLength })) return;

		if (!connection.isResyncPending) return;

		const completeOutcome = this.sendOneOutcome(connection, this.resyncFrame("resync.complete", currentSeq));
		if (completeOutcome === "dropped") this.resetResyncQueue(connection);
		if (completeOutcome !== "delivered") return;
		connection.lastReplayedSeq = currentSeq;
		this.flushResyncQueue(connection);
	}

	/**
	 * Sends the snapshot slice starting at `low`; false means the replay ended
	 * without completing (reset re-entrantly, closed, or a frame dropped — a
	 * drop resets from the last delivered seq, never a false complete).
	 */
	private replayBufferedEvents(input: {
		connection: ClientConnection;
		authorized: ReadonlySet<RealtimeScope>;
		low: number;
		snapshotHead: number;
		snapshotLength: number;
	}): boolean {
		const { connection, authorized, low, snapshotHead, snapshotLength } = input;
		for (let index = low; index < snapshotLength; index++) {
			// An overflow during replay already reset the client; nothing else in
			// this replay may be sent or the client would see a partial stream.
			if (!connection.isResyncPending) return false;
			const event = this.replayBuffer[snapshotHead + index - this.replayBase];
			if (!(event && authorized.has(event.scope))) continue;
			// Tentatively advance before sending: a send handler that emits live
			// events re-entrantly (and overflows the queue) must reset from this
			// seq. A dropped frame never reached the client, so roll back first.
			const previousSeq = connection.lastReplayedSeq;
			connection.lastReplayedSeq = event.seq;
			const outcome = this.sendOneOutcome(connection, connection.compact ? event.wire.compact : this.buildLegacyEnvelope(event.wire));
			if (outcome === "dropped") {
				connection.lastReplayedSeq = previousSeq;
				this.resetResyncQueue(connection);
			}
			if (outcome !== "delivered") return false;
		}

		return connection.isResyncPending;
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
	disconnectAuthSession(sessionId: string, reason = "Session revoked", code = 4001): number {
		return disconnectConnections(this.registry.findConnectionsByAuthSession(sessionId), (id) => this.unregister(id), reason, code);
	}

	/** Closes every socket that authenticated with the key, once the key is revoked, rotated or edited. */
	disconnectApiKey(apiKeyId: string): number {
		return disconnectConnections(this.registry.findConnectionsByApiKey(apiKeyId), (id) => this.unregister(id), "API key revoked");
	}

	/** Closes every socket of a user (ban, password change), optionally sparing one auth session. */
	disconnectUser(userId: string, exceptSessionId?: string): number {
		const connections = this.registry
			.findConnectionsByUser(userId)
			.filter((conn) => !exceptSessionId || conn.sessionId !== exceptSessionId);

		return disconnectConnections(connections, (id) => this.unregister(id), "Session revoked");
	}

	/**
	 * Closes every socket opened under a profile once its PIN or policy changed: the socket cached
	 * its admin scope at handshake, and the client re-handshakes with the new one. A retryable code,
	 * because the client is not signed out - only its cached scope is stale.
	 */
	disconnectProfile(profileId: string, reason = "Profile security changed"): number {
		return disconnectConnections(
			this.registry.findConnectionsByProfile(profileId),
			(id) => this.unregister(id),
			reason,
			WS_CLOSE_TRY_AGAIN_LATER,
		);
	}

	isSubscribedToPlaybackSession(connectionId: string, playbackSessionId: string): boolean {
		return this.registry.isSubscribed(connectionId, playbackSessionId);
	}

	getConnectedCount(): number {
		return this.registry.count();
	}

	/** True when the user has at least one live socket, used for room presence. */
	isUserOnline(userId: string): boolean {
		return this.registry.isUserOnline(userId);
	}

	sendToUser<E extends RealtimeEventName>(userId: string, type: E, payload: RealtimePayload<E>): void {
		this.sendToConnections(this.registry.findConnectionsByUser(userId), type, payload, `user:${userId}`);
	}

	/**
	 * Fan-out to several users under ONE sequence: `payloadJson` is already
	 * serialized by the caller (the plugin room size check), so it is embedded
	 * verbatim instead of being re-stringified per member. The replay buffer
	 * keeps one entry per distinct user scope sharing the same wire and byte
	 * weight, so a reconnecting member resyncs exactly as with `sendToUser`.
	 */
	sendSerializedToUsers(userIds: Iterable<string>, type: RealtimeEventName, payloadJson: string): void {
		const connections: ClientConnection[] = [];
		const scopes: RealtimeScope[] = [];
		const seen = new Set<string>();
		for (const userId of userIds) {
			if (seen.has(userId)) continue;
			seen.add(userId);
			scopes.push(`user:${userId}`);
			// One collect loop over the registry's user index: no per-member array.
			for (const connection of this.registry.iterateConnectionsByUser(userId)) connections.push(connection);
		}
		if (scopes.length === 0) return;

		const wire = this.buildWireEvent(type, payloadJson, scopes);
		this.dispatch(connections, wire);
	}

	sendToProfile<E extends RealtimeEventName>(profileId: string, type: E, payload: RealtimePayload<E>): void {
		this.sendToConnections(this.registry.findConnectionsByProfile(profileId), type, payload, `profile:${profileId}`);
	}

	/**
	 * System-level events (rescue state, resource alerts) carry no user data but
	 * are admin-panel material — non-admin connections must not receive them.
	 * The handshake flag resolves roles once per socket instead of once per event;
	 * the promise keeps the runtime listeners' await valid.
	 */
	sendToAdmins<E extends RealtimeEventName>(type: E, payload: RealtimePayload<E>): Promise<void> {
		this.broadcastToAdmins(type, payload);

		return Promise.resolve();
	}

	sendToSession<E extends RealtimeEventName>(sessionId: string, type: E, payload: RealtimePayload<E>): void {
		this.sendToConnections(this.registry.findConnectionsBySession(sessionId), type, payload, `session:${sessionId}`);
	}

	broadcast<E extends RealtimeEventName>(type: E, payload: RealtimePayload<E>): void {
		this.sendToConnections(this.registry.getAll(), type, payload, "global");
	}

	/**
	 * Admin-only fan-out from the handshake flag, without a role lookup per event.
	 * A role change takes effect on the next reconnect.
	 */
	broadcastToAdmins<E extends RealtimeEventName>(type: E, payload: RealtimePayload<E>): void {
		if (this.registry.count() === 0) return;

		this.sendToConnections(this.registry.findAdminConnections(), type, payload, "admin");
	}

	sendPlaybackCommand(targetSessionId: string, command: PlaybackCommand, senderProfileId?: string): boolean {
		const connections = this.registry.findConnectionsByPlaybackSession(targetSessionId);
		if (connections.length === 0) return false;

		const wire = this.serializeMessage(
			"playback:command",
			{
				sessionId: targetSessionId,
				command,
				senderProfileId,
			},
			`session:${targetSessionId}`,
		);

		return this.dispatch(connections, wire) > 0;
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
		this.shuttingDown = true;
		this.sweepTimer?.stop();
		this.sweepTimer = null;
		disconnectConnections([...this.registry.getAll()], (id) => this.unregister(id), "Server shutdown", 1001);
	}

	/** Control frames use the same wire shape as before; only `seq` varies by caller. */
	private resyncFrame(type: "resync.complete" | "resync.reset", seq: number, reason?: "gap"): string {
		return JSON.stringify({
			type,
			version: REALTIME_SCHEMA_VERSION,
			seq,
			...(reason ? { reason } : {}),
			occurredAt: new Date(this.now()).toISOString(),
		});
	}

	private serializeMessage<E extends RealtimeEventName>(
		type: E,
		payload: RealtimePayload<E> | undefined,
		scope: RealtimeScope,
	): RealtimeWireEvent {
		// A plugin may broadcast `undefined`; keep the envelope parseable.
		return this.buildWireEvent(type, JSON.stringify(payload ?? {}), [scope]);
	}

	/**
	 * Stamps one sequence and embeds the already-serialized payload verbatim.
	 * Only the canonical compact frame is built. The legacy aliases are rebuilt
	 * from its `data` slice for sockets that did not negotiate compact mode, so
	 * a compact client pays no duplicate-payload bytes at all. Every scope gets
	 * its own replay entry, all sharing this wire and weighed once.
	 */
	private buildWireEvent(type: RealtimeEventName, payloadJson: string | undefined, scopes: readonly RealtimeScope[]): RealtimeWireEvent {
		const seq = ++this.seq;
		const at = this.now();
		let timestamp: string;
		if (at === this.lastTimestampAt) {
			timestamp = this.lastTimestamp;
		} else {
			timestamp = new Date(at).toISOString();
			this.lastTimestampAt = at;
			this.lastTimestamp = timestamp;
		}
		let quotedType: string;
		if (type === this.lastType) {
			quotedType = this.lastTypeJson;
		} else {
			quotedType = JSON.stringify(type);
			this.lastType = type;
			this.lastTypeJson = quotedType;
		}
		// JSON.stringify yields undefined at runtime for a function/symbol
		// payload despite its lib types; keep the envelope parseable.
		const body = payloadJson ?? "{}";
		// ISO timestamps and integer seq/version need no JSON escaping; the
		// event name goes through JSON.stringify like any string value.
		const prefix = `{"version":${REALTIME_SCHEMA_VERSION},"type":${quotedType},"seq":${seq},"timestamp":"${timestamp}","data":`;
		const compact = `${prefix}${body}}`;
		// One scan measures the compact frame; the legacy weight and the
		// resync live-queue both reuse these numbers instead of rescanning.
		const compactBytes = Buffer.byteLength(compact, "utf8");
		const wire: RealtimeWireEvent = {
			compact,
			dataStart: prefix.length,
			dataEnd: prefix.length + body.length,
			timestamp,
			compactBytes,
			legacyBytes: legacyBytesForCompact(compactBytes, prefix.length, timestamp.length),
		};
		// Budget in legacy bytes: the cap must hold for a reconnecting legacy
		// socket even though only the smaller compact frame is retained.
		const bytes = wire.legacyBytes;
		for (const scope of scopes) this.replayBuffer.push({ seq, at, scope, wire, bytes });
		this.replayBufferBytes += bytes * scopes.length;
		this.trimReplayBuffer(at);

		return wire;
	}

	private sendToConnections<E extends RealtimeEventName>(
		connections: Iterable<ClientConnection>,
		type: E,
		payload: RealtimePayload<E>,
		scope: RealtimeScope,
	): void {
		// Record first: an event emitted while nobody is connected is exactly
		// what a later reconnect needs to replay. An empty target list still
		// records the replay entry; dispatch then simply delivers nowhere.
		const wire = this.serializeMessage(type, payload, scope);

		this.dispatch(connections, wire);
	}

	private primaryScope(connection: ClientConnection): RealtimeScope {
		return connection.profileId ? `profile:${connection.profileId}` : `user:${connection.userId}`;
	}

	/** Events sent to these scopes are safe to replay to this authenticated connection. */
	private authorizedScopes(connection: ClientConnection): Set<RealtimeScope> {
		const scopes = new Set<RealtimeScope>(["global", `user:${connection.userId}`]);
		if (connection.profileId) scopes.add(`profile:${connection.profileId}`);
		if (connection.sessionId) scopes.add(`session:${connection.sessionId}`);
		// `sendToSession` fans out to playback-session subscribers too, so a replay
		// that only knew the auth session silently dropped those events.
		for (const playbackSessionId of this.registry.getPlaybackSessionIds(connection.connectionId)) {
			scopes.add(`session:${playbackSessionId}`);
		}
		if (connection.isAdmin) scopes.add("admin");

		return scopes;
	}

	/** Live replay entries: physical entries from the oldest live slot to the end. */
	private replayLength(): number {
		return this.replayBuffer.length - (this.replayDropped - this.replayBase);
	}

	private isGapTooOld(since: number): boolean {
		const oldest = this.replayBuffer[this.replayDropped - this.replayBase]?.seq;
		if (oldest === undefined) return since < this.seq;

		return since < oldest - 1;
	}

	private trimReplayBuffer(at: number): void {
		const cutoff = at - RESYNC_BUFFER_MAX_AGE_MS;
		let head = this.replayDropped - this.replayBase;
		for (;;) {
			const oldest = this.replayBuffer[head];
			if (!oldest) break;
			// One seq is one fan-out and its entries stay adjacent. Dropping only
			// part of the group would tell a member whose own entry went that it is
			// caught up (isGapTooOld sees the surviving seq) while it misses the
			// event, so a group is dropped whole or kept whole.
			let groupEnd = head + 1;
			while (this.replayBuffer[groupEnd]?.seq === oldest.seq) groupEnd++;
			const live = this.replayBuffer.length - head;
			const overBytes = this.replayBufferBytes > RESYNC_BUFFER_MAX_BYTES && groupEnd < this.replayBuffer.length;
			if (live <= RESYNC_BUFFER_MAX_EVENTS && oldest.at >= cutoff && !overBytes) break;

			for (let index = head; index < groupEnd; index++) {
				const entry = this.replayBuffer[index];
				if (!entry) continue;
				this.replayBuffer[index] = undefined;
				this.replayBufferBytes -= entry.bytes;
			}
			this.replayDropped += groupEnd - head;
			head = groupEnd;
		}
		this.compactReplayBuffer();
	}

	/**
	 * Drops the cleared prefix once it is at least half the array (the ffmpeg
	 * stderr tail does the same), so the array stays bounded near twice the
	 * live cap. Replays address entries by absolute index, so moving slots
	 * here cannot misdirect an in-flight replay.
	 */
	private compactReplayBuffer(): void {
		if (this.replayLength() === 0) {
			this.replayBuffer.length = 0;
			this.replayBase = this.replayDropped;

			return;
		}
		const head = this.replayDropped - this.replayBase;
		if (head >= 512 && head * 2 >= this.replayBuffer.length) {
			this.replayBuffer.splice(0, head);
			this.replayBase = this.replayDropped;
		}
	}

	private flushResyncQueue(connection: ClientConnection): void {
		// Read through a closure: a send may reset the client re-entrantly, and a
		// direct property check is narrowed to `true` for the rest of the loop.
		const stillPending = (): boolean => connection.isResyncPending;
		// Sends can emit new events re-entrantly; keep draining so those events
		// are delivered after the replay instead of being dropped or duplicated.
		while (stillPending() && connection.pendingLiveCount > 0) {
			for (const message of connection.drainQueuedWhileResyncing()) {
				this.sendOne(connection, message);
				if (!stillPending()) return;
			}
		}
		connection.resyncPending = false;
	}

	private resetResyncQueue(connection: ClientConnection): void {
		connection.clearQueuedWhileResyncing();
		connection.resyncPending = false;
		this.logger.warn("Realtime resync queue overflow; resetting client", { connectionId: connection.connectionId });
		this.sendResyncReset(connection, connection.lastReplayedSeq);
	}

	/**
	 * Sends the reset frame that tells a client its stream has a gap. A dropped
	 * reset would leave it silently missing events (the live queue is already
	 * cleared), so an undeliverable one closes the socket: the client reconnects
	 * and resynchronizes from `since`.
	 */
	private sendResyncReset(connection: ClientConnection, seq: number): void {
		const outcome = this.sendOneOutcome(connection, this.resyncFrame("resync.reset", seq, "gap"));
		if (outcome !== "dropped") return;

		const reason = "Resync reset could not be delivered";
		this.logger.warn("Realtime resync reset could not be delivered; closing client", {
			connectionId: connection.connectionId,
			seq,
			reason,
		});
		connection.close(WS_CLOSE_TRY_AGAIN_LATER, reason);
		this.unregister(connection.connectionId);
	}

	/** Sends each socket the wire shape it negotiated, returns how many were delivered. */
	private dispatch(connections: Iterable<ClientConnection>, wire: RealtimeWireEvent): number {
		let delivered = 0;
		// One derivation serves every legacy socket in this fan-out, built only
		// when a legacy socket is present; the compact form is already
		// serialized and shared by all compact sockets.
		let legacy: string | undefined;
		for (const conn of connections) {
			let message: string;
			let bytes: number;
			if (conn.compact) {
				message = wire.compact;
				bytes = wire.compactBytes;
			} else {
				legacy ??= this.buildLegacyEnvelope(wire);
				message = legacy;
				bytes = wire.legacyBytes;
			}
			if (conn.resyncPending) {
				if (!conn.queueWhileResyncing(message, bytes)) this.resetResyncQueue(conn);
				continue;
			}
			if (this.sendOne(conn, message)) delivered++;
		}

		return delivered;
	}

	private sendOne(connection: ClientConnection, message: string): boolean {
		return this.sendOneOutcome(connection, message) === "delivered";
	}

	/** Like {@link sendOne}, but the caller decides what a drop means (the resync replay must not claim completeness after one). */
	private sendOneOutcome(connection: ClientConnection, message: string): SendOutcome {
		const outcome = connection.safeSend(message);
		if (outcome === "delivered") {
			this.totalMessagesSent++;

			return outcome;
		}

		// A dropped message stays registered: the buffer may drain. Only a closed
		// socket (peer gone, send threw, or the drop threshold was hit) is removed.
		if (outcome === "closed") {
			this.logger.debug("Realtime connection closed during dispatch", { connectionId: connection.connectionId });
			this.unregister(connection.connectionId);
		}

		return outcome;
	}

	registerConnectionAuthorizer(authorizer: ConnectionAuthorizer): void {
		this.authorizer = authorizer;
	}

	/**
	 * Re-checks every open socket against its account. A socket whose credential is gone is closed with a retryable
	 * code, so a client that still holds a valid sign-in reconnects at once and one that does not is refused at the handshake.
	 * A blocked account is closed with the auth code.
	 */
	async revalidateConnections(): Promise<number> {
		const authorizer = this.authorizer;
		if (!authorizer) return 0;

		let closed = 0;
		const verdicts = new Map<string, "ok" | "reauthenticate" | "revoked">();
		for (const conn of this.registry.getAll()) {
			const key = `${conn.userId}|${conn.sessionId ?? ""}|${conn.apiKeyId ?? ""}`;
			let verdict = verdicts.get(key);
			if (!verdict) {
				try {
					verdict = await authorizer({ userId: conn.userId, sessionId: conn.sessionId, apiKeyId: conn.apiKeyId });
				} catch (error) {
					// Fail closed for this credential only: a client that can still sign
					// in reconnects at once, and one bad credential must not block the
					// revalidation of every later socket in this round.
					this.logger.warn("Realtime revalidation failed; closing the connection for reauthentication", {
						connectionId: conn.connectionId,
						userId: conn.userId,
						error,
					});
					verdict = "reauthenticate";
				}
				verdicts.set(key, verdict);
			}
			if (verdict === "ok") continue;

			conn.close(verdict === "revoked" ? 4001 : WS_CLOSE_TRY_AGAIN_LATER, "Session no longer valid");
			this.unregister(conn.connectionId);
			closed++;
		}

		return closed;
	}

	/** One heartbeat pass, public so a test can drive it with a pinned clock. */
	runStaleSweep(): void {
		// An idle server has no sockets to keep alive: skip the timestamp and
		// heartbeat serialization on every stale-sweep tick.
		if (this.registry.count() === 0) return;

		const now = Date.now();
		const heartbeat = JSON.stringify({ type: "ping", occurredAt: new Date(now).toISOString() });
		// Deleting the current entry while iterating a Map is safe (the iterator
		// moves on), so the sweep walks the registry live instead of copying it.
		for (const conn of this.registry.getAll()) {
			// Only an inbound frame proves the peer is still there: a successful send
			// is a buffered write, and the heartbeat below itself resets Bun's WS idle
			// timer, so the transport never pings a half-open peer while the app keeps
			// writing (probed: heartbeats shorter than idleTimeout defeat it). Inbound
			// silence past the timeout is therefore the reap condition, not a failed
			// send.
			if (now - conn.lastInboundAt > CLIENT_STALE_TIMEOUT_MS) {
				this.logger.debug("Reaping stale realtime client connection", { connectionId: conn.connectionId });
				conn.close(1000, "Stale heartbeat");
				this.unregister(conn.connectionId);
				continue;
			}

			const outcome = conn.safeSend(heartbeat);
			if (outcome === "closed") {
				this.logger.debug("Realtime connection closed during heartbeat", { connectionId: conn.connectionId });
				this.unregister(conn.connectionId);
			}
		}
	}

	private startStaleSweep(): void {
		this.sweepTimer = new RecurringTimer(
			async () => {
				this.runStaleSweep();
				this.sweepTicks++;
				if (this.sweepTicks % REVALIDATE_EVERY_SWEEPS === 0) await this.revalidateConnections();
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
