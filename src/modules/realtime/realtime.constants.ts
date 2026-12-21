/**
 * Upper bound of playback-session subscriptions a single WebSocket can hold.
 * Prevents malicious or misbehaving clients from leaking memory via unlimited `subscribe_session`.
 */
export const MAX_SESSION_SUBSCRIPTIONS_PER_CONNECTION = 10;

/** Hard ceiling on open realtime sockets, so one account or a buggy client cannot exhaust memory. */
export const MAX_REALTIME_CONNECTIONS = 10_000;
export const MAX_REALTIME_CONNECTIONS_PER_USER = 32;

/**
 * Inactive duration before a WebSocket connection without ping/activity is considered stale.
 */
export const CLIENT_STALE_TIMEOUT_MS = 60_000;

/**
 * Sweep interval for reaping closed or unresponsive sockets.
 */
export const STALE_SWEEP_INTERVAL_MS = 30_000;

/** Open sockets are re-checked against their account every this many sweeps (two sweeps, one minute). */
export const REVALIDATE_EVERY_SWEEPS = 2;

/** WebSocket close code "Try Again Later". */
export const WS_CLOSE_TRY_AGAIN_LATER = 1013;

/** WebSocket close code "Policy Violation" — used when a resync claims another scope. */
export const WS_CLOSE_POLICY_VIOLATION = 1008;

/** WebSocket close code "Internal Error" — a socket whose send threw is closed with it. */
export const WS_CLOSE_INTERNAL_ERROR = 1011;

/** Bounded replay window: the newest events and nothing older than five minutes. */
export const RESYNC_BUFFER_MAX_EVENTS = 500;
export const RESYNC_BUFFER_MAX_AGE_MS = 5 * 60_000;
/** Serialized bytes kept for replay: one oversized event stays, older ones are dropped past this cap. */
export const RESYNC_BUFFER_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Ceilings for live frames held for one connection while its resync replay runs.
 * Past either bound the queue is dropped and the client is told to refetch state.
 */
export const RESYNC_LIVE_QUEUE_MAX_MESSAGES = 2_000;
export const RESYNC_LIVE_QUEUE_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Inbound frame ceiling, in BYTES. The transport applies it as
 * `maxPayloadLength` and the protocol repeats it in the same unit before
 * parsing. Bytes, not UTF-16 units: a multibyte frame can be under 16,384
 * characters and still over 16 KiB, and the transport would kill it with 1009
 * before `onMessage` - so the byte bound is the one that wins everywhere.
 */
export const REALTIME_MAX_INBOUND_BYTES = 16 * 1024;

/**
 * Bun WebSocket transport bounds for the realtime socket, applied as server config:
 * Elysia 1.4.32 stores per-route ws options on the route but never forwards them to
 * `Bun.serve`, so an option declared inside `.ws(...)` has no effect (verified: a
 * route-level `maxPayloadLength` of 1 KiB still accepted a 4 KiB message).
 *
 * `backpressureLimit` matches the live queue bound, so a legitimate resync burst
 * still fits, while a stuck client's send buffer stops at 8 MiB instead of Bun's
 * 16 MiB default (measured: 16.02 MiB buffered at the default, 8.02 MiB with this
 * limit). `closeOnBackpressureLimit` closes such a client instead of silently
 * dropping its events; the client reconnects and resynchronizes from `since`.
 */
export const REALTIME_WEBSOCKET_OPTIONS = {
	maxPayloadLength: REALTIME_MAX_INBOUND_BYTES,
	backpressureLimit: RESYNC_LIVE_QUEUE_MAX_BYTES,
	closeOnBackpressureLimit: true,
} as const;
