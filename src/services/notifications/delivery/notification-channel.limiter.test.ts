import { describe, expect, test } from "bun:test";

import { HOUR } from "@/config/server/server.constants";

import { NotificationChannelLimiter } from "./notification-channel.limiter";

const START = new Date(2026, 0, 1, 12, 0);

describe("notification channel hourly limit", () => {
	test("drops deliveries once the channel budget is spent", () => {
		const limiter = new NotificationChannelLimiter();

		expect(limiter.decide("plugin-a:channel", "First", 2, START)).toEqual({ allowed: true, digest: null });
		expect(limiter.decide("plugin-a:channel", "Second", 2, START)).toEqual({ allowed: true, digest: null });
		expect(limiter.decide("plugin-a:channel", "Third", 2, START)).toEqual({ allowed: false, digest: null });
	});

	test("sends a digest of suppressed deliveries on the next allowed slot", () => {
		const limiter = new NotificationChannelLimiter();
		limiter.decide("plugin-a:channel", "First", 1, START);
		limiter.decide("plugin-a:channel", "Second", 1, new Date(START.getTime() + 60_000));
		limiter.decide("plugin-a:channel", "Third", 1, new Date(START.getTime() + 120_000));

		const next = limiter.decide("plugin-a:channel", "Fourth", 1, new Date(START.getTime() + HOUR + 1_000));

		expect(next).toEqual({ allowed: true, digest: { count: 2, sample: ["Second", "Third"] } });
	});

	test("leaves an unlimited channel alone when the limit is unset", () => {
		const limiter = new NotificationChannelLimiter();

		for (let index = 0; index < 100; index++) {
			expect(limiter.decide("plugin-a:channel", `Notice ${index}`, 0, START)).toEqual({ allowed: true, digest: null });
		}
	});
});

describe("notification channel stamp expiry", () => {
	test("drops a stamp exactly one hour old while keeping the next one", () => {
		const limiter = new NotificationChannelLimiter();

		expect(limiter.decide("plugin-a:channel", "First", 2, START)).toEqual({ allowed: true, digest: null });
		expect(limiter.decide("plugin-a:channel", "Second", 2, new Date(START.getTime() + 60_000))).toEqual({
			allowed: true,
			digest: null,
		});
		// First sits exactly on the cutoff and expires; Second is still inside the hour.
		expect(limiter.decide("plugin-a:channel", "Third", 2, new Date(START.getTime() + HOUR))).toEqual({
			allowed: true,
			digest: null,
		});
		expect(limiter.decide("plugin-a:channel", "Fourth", 2, new Date(START.getTime() + HOUR))).toEqual({
			allowed: false,
			digest: null,
		});
		// Second now sits exactly on the cutoff and expires, freeing its slot for Fifth.
		expect(limiter.decide("plugin-a:channel", "Fifth", 2, new Date(START.getTime() + HOUR + 60_000))).toEqual({
			allowed: true,
			digest: { count: 1, sample: ["Fourth"] },
		});
		expect(limiter.decide("plugin-a:channel", "Sixth", 2, new Date(START.getTime() + HOUR + 60_000))).toEqual({
			allowed: false,
			digest: null,
		});
	});

	test("keeps in-window stamps while dropping the expired ones around them", () => {
		const limiter = new NotificationChannelLimiter();
		limiter.decide("plugin-a:channel", "Oldest", 3, START);
		limiter.decide("plugin-a:channel", "Middle", 3, new Date(START.getTime() + 30 * 60_000));
		limiter.decide("plugin-a:channel", "Newest", 3, new Date(START.getTime() + 50 * 60_000));

		// Oldest has expired; Middle and Newest still hold two of the three slots.
		expect(limiter.decide("plugin-a:channel", "Fourth", 3, new Date(START.getTime() + 61 * 60_000))).toEqual({
			allowed: true,
			digest: null,
		});
		expect(limiter.decide("plugin-a:channel", "Fifth", 3, new Date(START.getTime() + 61 * 60_000))).toEqual({
			allowed: false,
			digest: null,
		});
		// Middle has now expired too, so Sixth takes its slot and carries Fifth's digest.
		expect(limiter.decide("plugin-a:channel", "Sixth", 3, new Date(START.getTime() + 91 * 60_000))).toEqual({
			allowed: true,
			digest: { count: 1, sample: ["Fifth"] },
		});
		expect(limiter.decide("plugin-a:channel", "Seventh", 3, new Date(START.getTime() + 91 * 60_000))).toEqual({
			allowed: false,
			digest: null,
		});
	});
});

describe("notification channel stamp retention", () => {
	test("retains fresh stamps through repeated over-limit decides until each crosses the hour", () => {
		const limiter = new NotificationChannelLimiter();
		limiter.decide("plugin-a:channel", "First", 2, START);
		limiter.decide("plugin-a:channel", "Second", 2, new Date(START.getTime() + 10 * 60_000));

		for (const minutes of [20, 30, 40]) {
			expect(limiter.decide("plugin-a:channel", `Dropped ${minutes}`, 2, new Date(START.getTime() + minutes * 60_000))).toEqual({
				allowed: false,
				digest: null,
			});
		}
		// First crosses the hour; both fresh stamps survive the denied decides above.
		expect(limiter.decide("plugin-a:channel", "Sixth", 2, new Date(START.getTime() + 61 * 60_000))).toEqual({
			allowed: true,
			digest: { count: 3, sample: ["Dropped 20", "Dropped 30", "Dropped 40"] },
		});
		expect(limiter.decide("plugin-a:channel", "Seventh", 2, new Date(START.getTime() + 61 * 60_000))).toEqual({
			allowed: false,
			digest: null,
		});
		// Second crosses the hour next, freeing exactly one slot.
		expect(limiter.decide("plugin-a:channel", "Eighth", 2, new Date(START.getTime() + 71 * 60_000))).toEqual({
			allowed: true,
			digest: { count: 1, sample: ["Seventh"] },
		});
	});

	test("records nothing while the limit is zero", () => {
		const limiter = new NotificationChannelLimiter();

		expect(limiter.decide("plugin-a:channel", "Unlimited", 0, START)).toEqual({ allowed: true, digest: null });
		expect(limiter.size).toBe(0);

		expect(limiter.decide("plugin-a:channel", "Limited", 1, new Date(START.getTime() + 2 * 60_000))).toEqual({
			allowed: true,
			digest: null,
		});
		expect(limiter.decide("plugin-a:channel", "Still unlimited", 0, new Date(START.getTime() + 3 * 60_000))).toEqual({
			allowed: true,
			digest: null,
		});
		expect(limiter.decide("plugin-a:channel", "Dropped", 1, new Date(START.getTime() + 4 * 60_000))).toEqual({
			allowed: false,
			digest: null,
		});
		// The zero-limit decide two hours in neither records a stamp nor clears the pending digest.
		expect(limiter.decide("plugin-a:channel", "Unlimited again", 0, new Date(START.getTime() + 120 * 60_000))).toEqual({
			allowed: true,
			digest: null,
		});
		expect(limiter.decide("plugin-a:channel", "Next window", 1, new Date(START.getTime() + 120 * 60_000))).toEqual({
			allowed: true,
			digest: { count: 1, sample: ["Dropped"] },
		});
		expect(limiter.decide("plugin-a:channel", "Over again", 1, new Date(START.getTime() + 120 * 60_000))).toEqual({
			allowed: false,
			digest: null,
		});
	});

	test("bounds the number of tracked channels", () => {
		const limiter = new NotificationChannelLimiter();
		for (let index = 0; index < 65; index++) {
			limiter.decide(`plugin-${index}:channel`, "Notice", 1, START);
		}

		expect(limiter.size).toBe(64);
	});
});
