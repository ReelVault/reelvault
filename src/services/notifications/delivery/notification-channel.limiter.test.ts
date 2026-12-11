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

	test("bounds the number of tracked channels", () => {
		const limiter = new NotificationChannelLimiter();
		for (let index = 0; index < 65; index++) {
			limiter.decide(`plugin-${index}:channel`, "Notice", 1, START);
		}

		expect(limiter.size).toBe(64);
	});
});
