import { MemoryCache } from "@/utils/cache/memory.cache";

import {
	DEFAULT_COALESCE_GROUP,
	DIGEST_SAMPLE_LIMIT,
	MAX_COALESCER_ITEMS_PER_KEY,
	MAX_COALESCER_KEYS,
	NOTIFICATION_QUIET_WINDOW_MS,
	notificationQuietWindowMs,
} from "./notification-coalescer.constants";
import type { CoalesceItem, CoalesceOutcome } from "./notification-coalescer.types";

export interface CoalesceSummary {
	count: number;
	counts: Record<string, number>;
	sample: string[];
}

/**
 * The digest shape shared by bulk-source coalescing and the delivery-window digest.
 * Delivery items carry their group as `type` instead of `group`, so both read directly.
 */
export function summarizeCoalescedItems(
	items: ReadonlyArray<{ label: string; group?: string | undefined; type?: string | undefined }>,
): CoalesceSummary {
	const counts: Record<string, number> = {};
	for (const item of items) {
		const group = item.group ?? item.type ?? DEFAULT_COALESCE_GROUP;
		counts[group] = (counts[group] ?? 0) + 1;
	}

	return {
		count: items.length,
		counts,
		sample: items.slice(0, DIGEST_SAMPLE_LIMIT).map((item) => item.label),
	};
}

/**
 * Server-side gate for bulk notification sources. One idempotency key (a scan, a
 * show) owns one quiet window; an item key already reported in that window is
 * dropped. Fresh items are coalesced into one delivery: the original single
 * event when exactly one item changed, otherwise a digest with counts + sample.
 *
 * Both dimensions are bounded: keys by LRU/TTL, items per key by a hard ceiling.
 * Items are pulled lazily from the iterable; consumption stops at the ceiling,
 * so a generator feed never materializes the items past it.
 */
export class NotificationCoalescer {
	private readonly recent = new MemoryCache<Set<string>>({
		// Per-insert expiry reads the live setting; the sweep cadence stays fixed.
		expiresAt: () => Date.now() + notificationQuietWindowMs(),
		sweepIntervalMs: NOTIFICATION_QUIET_WINDOW_MS,
		maxSize: MAX_COALESCER_KEYS,
		name: "notifications.coalescer",
	});

	/** Remembered keys — observable so a flood cannot grow the gate without bound. */
	get keyCount(): number {
		return this.recent.size;
	}

	/** Remembered item keys for one idempotency key. */
	itemCount(idempotencyKey: string): number {
		return this.recent.get(idempotencyKey)?.size ?? 0;
	}

	clear(): void {
		this.recent.clear();
	}

	/**
	 * Drops item keys remembered from a coalesce whose delivery then failed, so the
	 * next report of the same items is fresh again instead of suppressed for the
	 * rest of the window. Keys already delivered earlier stay remembered.
	 */
	forget(idempotencyKey: string, itemKeys: Iterable<string>): void {
		const seen = this.recent.get(idempotencyKey);
		if (!seen) return;
		for (const itemKey of itemKeys) seen.delete(itemKey);
	}

	/** Forgets the fresh item keys of a delivered-nowhere outcome (single or digest). */
	forgetOutcome(idempotencyKey: string, outcome: Exclude<CoalesceOutcome, { status: "suppressed" }>): void {
		this.forget(idempotencyKey, outcome.status === "single" ? [outcome.item.itemKey] : outcome.itemKeys);
	}

	coalesce(idempotencyKey: string, items: Iterable<CoalesceItem>): CoalesceOutcome {
		const seen = this.recent.get(idempotencyKey) ?? new Set<string>();
		const fresh: CoalesceItem[] = [];
		for (const item of items) {
			if (seen.has(item.itemKey)) continue;
			if (seen.size >= MAX_COALESCER_ITEMS_PER_KEY) break;
			seen.add(item.itemKey);
			fresh.push(item);
		}
		this.recent.set(idempotencyKey, seen);

		const [first] = fresh;
		if (!first) return { status: "suppressed" };
		if (fresh.length === 1) return { status: "single", item: first };

		return { status: "digest", ...summarizeCoalescedItems(fresh), itemKeys: fresh.map((item) => item.itemKey) };
	}
}

export function createNotificationCoalescer(): NotificationCoalescer {
	return new NotificationCoalescer();
}

export const notificationCoalescer = new NotificationCoalescer();
