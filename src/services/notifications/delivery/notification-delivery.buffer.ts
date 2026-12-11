import { summarizeCoalescedItems } from "@/services/notifications/coalescer/notification-coalescer.service";
import type { CoalesceItem } from "@/services/notifications/coalescer/notification-coalescer.types";
import type { NotificationCategory } from "@/services/notifications/preferences/notification-categories.policy";
import type { DeliveryDecision } from "./notification-delivery.policy";

export const MAX_DIGEST_KEYS = 64;
export const MAX_DIGEST_ITEMS_PER_KEY = 1_000;

export const DIGEST_NOTIFICATION_CODE = "notification.digest";
export const DIGEST_NOTIFICATION_TITLE = "notification.digest";

/** One notification waiting for its digest window or the end of quiet hours. */
export interface BufferedNotification {
	id: string;
	userId: string;
	profileId?: string | undefined;
	category: NotificationCategory;
	type: string;
	title: string;
	message: string | null;
	link: string | null;
	data: Record<string, unknown>;
	sourcePluginId?: string | null | undefined;
	/** Stable identity; a repeat inside the buffer is suppressed. */
	itemKey: string;
	label: string;
}

export interface DigestNotification {
	userId: string;
	profileId: string | undefined;
	category: NotificationCategory;
	type: "notification_digest";
	title: typeof DIGEST_NOTIFICATION_TITLE;
	link: string | null;
	data: {
		code: typeof DIGEST_NOTIFICATION_CODE;
		category: NotificationCategory;
		count: number;
		counts: Record<string, number>;
		sample: string[];
	};
}

interface PendingDelivery {
	items: BufferedNotification[];
	seen: Set<string>;
	dueAt: number;
	digest: boolean;
	timer: ReturnType<typeof setTimeout> | undefined;
}

function bufferKey(item: Pick<BufferedNotification, "userId" | "profileId" | "category">): string {
	return `${item.userId}:${item.profileId ?? ""}:${item.category}`;
}

/**
 * Bounded in-memory window for non-critical delivery. A digest holds one item
 * per stable key and flushes as a single notification with counts and a sample;
 * quiet-hours items flush one by one when digests are off. Both the number of
 * keys and the number of items per key are hard-capped, so a flood cannot grow
 * the buffer without bound.
 */
export class NotificationDeliveryBuffer {
	private readonly pending = new Map<string, PendingDelivery>();
	private readonly onDigest: (digest: DigestNotification) => void;
	private readonly onQueued: (item: BufferedNotification) => void;

	constructor(onDigest: (digest: DigestNotification) => void, onQueued: (item: BufferedNotification) => void) {
		this.onDigest = onDigest;
		this.onQueued = onQueued;
	}

	get size(): number {
		return this.pending.size;
	}

	enqueue(item: BufferedNotification, decision: DeliveryDecision, now: Date): void {
		if (decision.action !== "digest" && decision.action !== "queue") return;

		const key = bufferKey(item);
		let pending = this.pending.get(key);
		if (!pending) {
			if (this.pending.size >= MAX_DIGEST_KEYS) {
				const oldestKey = this.pending.keys().next().value;
				if (oldestKey) this.discard(oldestKey);
			}
			pending = { items: [], seen: new Set(), dueAt: Number.POSITIVE_INFINITY, digest: false, timer: undefined };
			this.pending.set(key, pending);
		}

		if (pending.seen.has(item.itemKey) || pending.items.length >= MAX_DIGEST_ITEMS_PER_KEY) return;
		pending.seen.add(item.itemKey);
		pending.items.push(item);
		pending.digest = decision.action === "digest";

		const dueAt = now.getTime() + Math.max(1, decision.delayMs);
		if (dueAt < pending.dueAt) {
			pending.dueAt = dueAt;
			this.schedule(pending, dueAt, now);
		}
	}

	/** Flushes every window whose deadline has passed; also the timer's entry point. */
	flushDue(now: Date): void {
		for (const [key, pending] of this.pending) {
			if (pending.dueAt <= now.getTime()) this.flush(key, pending);
		}
	}

	/** Delivers every window now, whatever its deadline. Shutdown uses it: a timer cannot fire once the process is exiting. */
	flushAll(): void {
		const entries = [...this.pending];
		for (const [key, pending] of entries) this.flush(key, pending);
	}

	clear(): void {
		for (const key of this.pending.keys()) this.discard(key);
	}

	private schedule(pending: PendingDelivery, dueAt: number, now: Date): void {
		if (pending.timer) clearTimeout(pending.timer);

		const delay = Math.max(1, dueAt - now.getTime());
		pending.timer = setTimeout(() => this.flushDue(new Date()), delay);
		pending.timer.unref();
	}

	private discard(key: string): void {
		const pending = this.pending.get(key);
		if (pending?.timer) clearTimeout(pending.timer);
		this.pending.delete(key);
	}

	private flush(key: string, pending: PendingDelivery): void {
		this.discard(key);
		if (pending.digest) {
			const items: CoalesceItem[] = pending.items.map((item) => ({ itemKey: item.itemKey, label: item.label, group: item.type }));
			const summary = summarizeCoalescedItems(items);
			const [first] = pending.items;
			if (!first) return;

			this.onDigest({
				userId: first.userId,
				profileId: first.profileId,
				category: first.category,
				type: "notification_digest",
				title: DIGEST_NOTIFICATION_TITLE,
				link: first.link,
				data: {
					code: DIGEST_NOTIFICATION_CODE,
					category: first.category,
					count: summary.count,
					counts: summary.counts,
					sample: summary.sample,
				},
			});

			return;
		}

		for (const item of pending.items) this.onQueued(item);
	}
}
