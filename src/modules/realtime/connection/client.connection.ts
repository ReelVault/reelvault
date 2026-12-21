import {
	RESYNC_LIVE_QUEUE_MAX_BYTES,
	RESYNC_LIVE_QUEUE_MAX_MESSAGES,
	WS_CLOSE_INTERNAL_ERROR,
	WS_CLOSE_TRY_AGAIN_LATER,
} from "@/modules/realtime/realtime.constants";
import type { ClientConnectionInput, RealtimeSocket } from "@/modules/realtime/realtime.types";

/**
 * Bun `send` sentinels (bun-types `ServerWebSocketSendStatus`): a positive status
 * is the bytes written, `0` means the message was dropped for a non-empty frame
 * (an empty frame succeeds with `0`, so only a non-empty send reads `0` as a
 * loss), and `-1` means backpressure - the message was accepted but the socket
 * is over its limit and still queues it.
 */
const WS_DROPPED = 0;
/** Consecutive drops after which the connection is closed so the client resyncs on reconnect. */
const MAX_CONSECUTIVE_DROPS = 5;

export type SendOutcome = "delivered" | "dropped" | "closed";

export class ClientConnection {
	readonly connectionId: string;
	readonly userId: string;
	profileId: string | null;
	readonly sessionId: string | null;
	readonly apiKeyId: string | null;
	/** True when the handshake user had the admin role; set once, re-resolved on reconnect. */
	readonly isAdmin: boolean;
	/** True when the socket negotiated the compact envelope at the handshake. */
	readonly compact: boolean;
	private readonly socket: RealtimeSocket;
	private consecutiveDrops = 0;
	/** While replaying, live events are queued instead of sent — see RealtimeService.resync. */
	resyncPending = false;
	/** Highest sequence the client is known to have received from the current replay. */
	lastReplayedSeq = 0;
	private readonly queuedLive: string[] = [];
	private queuedLiveBytes = 0;
	/**
	 * Last inbound frame from the peer (or registration). A successful send only
	 * proves the kernel buffered a write, so this is the sole liveness signal the
	 * stale sweep can trust.
	 */
	lastInboundAt: number;

	constructor(input: ClientConnectionInput) {
		this.connectionId = input.connectionId;
		this.userId = input.userId;
		this.profileId = input.profileId ?? null;
		this.sessionId = input.sessionId ?? null;
		this.apiKeyId = input.apiKeyId ?? null;
		this.isAdmin = input.isAdmin === true;
		this.compact = input.compact === true;
		this.socket = input.socket;
		this.lastInboundAt = Date.now();
	}

	touch(): void {
		this.lastInboundAt = Date.now();
	}

	safeSend(serializedMessage: string): SendOutcome {
		try {
			if (typeof this.socket.readyState === "number" && this.socket.readyState > 1) {
				return "closed";
			}

			const result = this.socket.send(serializedMessage);
			if (result === WS_DROPPED && serializedMessage.length > 0) {
				// The message never reached the client. After enough drops close the
				// socket so the client reconnects and resynchronizes instead of
				// silently missing events.
				this.consecutiveDrops++;
				if (this.consecutiveDrops >= MAX_CONSECUTIVE_DROPS) {
					this.close(WS_CLOSE_TRY_AGAIN_LATER, "Client too slow");
					return "closed";
				}

				return "dropped";
			}

			// `-1` is backpressure, not loss: the frame is queued and will be
			// written once the peer drains, so it neither advances a replay past a
			// missing frame nor builds a drop streak. Resetting the streak here is
			// the pinned choice (a queued frame is not a lost one; a socket that
			// stays over its limit is closed by Bun at backpressureLimit, see
			// REALTIME_WEBSOCKET_OPTIONS), not an accident of the branch order.
			this.consecutiveDrops = 0;

			return "delivered";
		} catch {
			// A socket whose send threw is unusable: close it here, or it stays open
			// after the caller unregisters it and keeps accepting inbound frames.
			this.close(WS_CLOSE_INTERNAL_ERROR, "Send failed");

			return "closed";
		}
	}

	/**
	 * Holds a live frame until the replay finishes. `false` means either bound was
	 * exceeded and the queue was cleared: the caller must reset the client instead
	 * of delivering a partial stream. `bytes` is the frame's exact UTF-8 length,
	 * precomputed by the caller when the wire was built.
	 */
	queueWhileResyncing(serializedMessage: string, bytes: number): boolean {
		if (this.queuedLive.length >= RESYNC_LIVE_QUEUE_MAX_MESSAGES || this.queuedLiveBytes + bytes > RESYNC_LIVE_QUEUE_MAX_BYTES) {
			this.clearQueuedWhileResyncing();

			return false;
		}

		this.queuedLive.push(serializedMessage);
		this.queuedLiveBytes += bytes;

		return true;
	}

	drainQueuedWhileResyncing(): string[] {
		this.queuedLiveBytes = 0;

		return this.queuedLive.splice(0);
	}

	clearQueuedWhileResyncing(): void {
		this.queuedLive.length = 0;
		this.queuedLiveBytes = 0;
	}

	/** Read through a getter so re-entrant resets are visible to the replay loop. */
	get isResyncPending(): boolean {
		return this.resyncPending;
	}

	get pendingLiveCount(): number {
		return this.queuedLive.length;
	}

	get pendingLiveBytes(): number {
		return this.queuedLiveBytes;
	}

	close(code = 1000, reason = "Normal closure"): void {
		try {
			this.socket.close?.(code, reason);
		} catch {
			// Sockets can already be terminated
		}
	}
}
