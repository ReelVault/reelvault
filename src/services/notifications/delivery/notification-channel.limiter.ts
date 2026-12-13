import { HOUR } from "@/config/server/server.constants";

export const MAX_CHANNEL_LIMIT_KEYS = 64;
export const MAX_CHANNEL_DIGEST_SAMPLE = 5;
export const CHANNEL_DIGEST_CODE = "notification.channel.digest";
export const CHANNEL_RATE_LIMITED_CODE = "notifications.channel.rate_limited";

interface ChannelBucket {
	timestamps: number[];
	suppressed: number;
	sample: string[];
}

export interface ChannelLimitDecision {
	allowed: boolean;
	/** Suppressed deliveries from the previous window, delivered as one digest on the next allowed slot. */
	digest: { count: number; sample: string[] } | null;
}

/**
 * Rolling one-hour budget per plugin channel. Every dimension is bounded: at
 * most 64 channel keys, at most `limit` timestamps per key and a fixed sample.
 * An over-budget channel drops individual deliveries; the next allowed slot
 * carries a digest of what was dropped instead of replaying it item by item.
 */
export class NotificationChannelLimiter {
	private readonly buckets = new Map<string, ChannelBucket>();

	clear(): void {
		this.buckets.clear();
	}

	get size(): number {
		return this.buckets.size;
	}

	decide(key: string, label: string, limitPerHour: number, now: Date = new Date()): ChannelLimitDecision {
		if (limitPerHour <= 0) return { allowed: true, digest: null };

		let bucket = this.buckets.get(key);
		if (!bucket) {
			if (this.buckets.size >= MAX_CHANNEL_LIMIT_KEYS) {
				const oldest = this.buckets.keys().next().value;
				if (oldest) this.buckets.delete(oldest);
			}
			bucket = { timestamps: [], suppressed: 0, sample: [] };
			this.buckets.set(key, bucket);
		}

		const nowMs = now.getTime();
		const cutoff = nowMs - HOUR;
		const timestamps = bucket.timestamps;
		let retained = 0;
		for (const timestamp of timestamps) {
			if (timestamp > cutoff) timestamps[retained++] = timestamp;
		}
		timestamps.length = retained;
		if (timestamps.length >= limitPerHour) {
			bucket.suppressed++;
			if (bucket.sample.length < MAX_CHANNEL_DIGEST_SAMPLE) bucket.sample.push(label);

			return { allowed: false, digest: null };
		}

		timestamps.push(nowMs);
		const digest = bucket.suppressed > 0 ? { count: bucket.suppressed, sample: bucket.sample } : null;
		bucket.suppressed = 0;
		bucket.sample = [];

		return { allowed: true, digest };
	}
}

export const notificationChannelLimiter = new NotificationChannelLimiter();
