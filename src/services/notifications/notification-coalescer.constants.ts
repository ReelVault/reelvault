import { MINUTE } from "@/config/server/server.constants";

/** An event idempotency key stays quiet for this long; a later event opens a new window. */
export const NOTIFICATION_QUIET_WINDOW_MS = 5 * MINUTE;

/** How many recent keys the gate remembers. Eviction is LRU via the bounded cache. */
export const MAX_COALESCER_KEYS = 64;

/** Per-key item ceiling: a flood still yields one digest, with only a bounded sample retained. */
export const MAX_COALESCER_ITEMS_PER_KEY = 1_000;

export const DIGEST_SAMPLE_LIMIT = 5;

export const DEFAULT_COALESCE_GROUP = "items";
