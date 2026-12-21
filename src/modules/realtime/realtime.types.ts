export interface RealtimeSocket {
	/** Bun status: bytes written when positive, `-1` for backpressure (queued), `0` when dropped. */
	send(data: string): number | undefined;
	close?(code?: number, reason?: string): void;
	readonly readyState?: number;
}

export interface ClientConnectionInput {
	readonly connectionId: string;
	readonly userId: string;
	readonly profileId?: string | null | undefined;
	readonly sessionId?: string | null | undefined;
	/** The integration key the socket authenticated with, so revoking the key can close it. */
	readonly apiKeyId?: string | null | undefined;
	/** Resolved at the handshake so admin-only broadcasts need no per-event DB lookup. */
	readonly isAdmin?: boolean | undefined;
	/** Negotiated at the handshake with `?compact=1`; legacy sockets keep both aliases. */
	readonly compact?: boolean | undefined;
	readonly socket: RealtimeSocket;
	readonly resync?: RealtimeResyncRequest | undefined;
}

/** Fan-out target recorded with every emitted event, used to authorize replay. */
export type RealtimeScope = `profile:${string}` | `user:${string}` | `session:${string}` | "global" | "admin";

/**
 * One event's wire forms. The compact form is canonical and the only one kept in
 * the replay buffer; the legacy form is rebuilt from the `data` slice when a
 * socket that did not negotiate compact mode is served.
 */
export interface RealtimeWireEvent {
	readonly compact: string;
	/** Start of the `data` value inside `compact`. */
	readonly dataStart: number;
	/** End of the `data` value inside `compact` (the closing brace follows it). */
	readonly dataEnd: number;
	readonly timestamp: string;
	/** UTF-8 bytes of `compact`, measured once when the wire is built. */
	readonly compactBytes: number;
	/** UTF-8 bytes of the legacy envelope, derived from `compactBytes` when the wire is built. */
	readonly legacyBytes: number;
}

export interface BufferedRealtimeEvent {
	readonly seq: number;
	readonly at: number;
	readonly scope: RealtimeScope;
	readonly wire: RealtimeWireEvent;
	/** Legacy wire bytes — the worst case, so replay caps stay socket-independent. */
	readonly bytes: number;
}

export interface RealtimeResyncRequest {
	readonly since: number;
	/** Client's scope claim; must match the scope resolved from the authenticated connection. */
	readonly scope?: string | undefined;
}

export interface RealtimeStats {
	readonly totalConnections: number;
	readonly uniqueUsers: number;
	readonly uniqueProfiles: number;
	readonly uniquePlaybackSessions: number;
	readonly totalMessagesSent: number;
	readonly uptimeMs: number;
}
