import { MINUTE } from "@/config/server/server.constants";
import { systemSettingsStore } from "@/config/system-settings.store";

/** Default quiet window and the cadence at which expired keys are swept. */
export const NOTIFICATION_QUIET_WINDOW_MS = 5 * MINUTE;

/** Read per insert so an administrator changing the window affects new keys without a restart. */
export function notificationQuietWindowMs(): number {
	return systemSettingsStore.get("notifications.coalesceQuietWindowMs");
}

/** How many recent keys the gate remembers. Eviction is LRU via the bounded cache. */
export const MAX_COALESCER_KEYS = 64;

/** Per-key item ceiling: a flood still yields one digest, with only a bounded sample retained. */
export const MAX_COALESCER_ITEMS_PER_KEY = 1_000;

export const DIGEST_SAMPLE_LIMIT = 5;

export const DEFAULT_COALESCE_GROUP = "items";
