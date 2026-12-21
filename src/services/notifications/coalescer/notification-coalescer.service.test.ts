import { afterEach, describe, expect, setSystemTime, test } from "bun:test";

import { systemSettingsStore } from "@/config/system-settings.store";

import { createNotificationCoalescer } from "./notification-coalescer.service";
import type { CoalesceItem } from "./notification-coalescer.types";

afterEach(() => {
	setSystemTime();
	systemSettingsStore.clearRuntimeValues();
});

function additions(count: number): CoalesceItem[] {
	return Array.from({ length: count }, (_, index) => ({
		itemKey: `/media/title-${index}.mkv`,
		label: `title-${index}.mkv`,
		group: "added",
	}));
}

describe("NotificationCoalescer", () => {
	test("coalesces one hundred scan additions into one digest with a bounded sample", () => {
		const coalescer = createNotificationCoalescer();

		const outcome = coalescer.coalesce("library_added:library-1", additions(100));

		expect(outcome).toEqual({
			status: "digest",
			count: 100,
			counts: { added: 100 },
			sample: ["title-0.mkv", "title-1.mkv", "title-2.mkv", "title-3.mkv", "title-4.mkv"],
			itemKeys: additions(100).map((item) => item.itemKey),
		});
	});

	test("suppresses a repeated item key inside the quiet window", () => {
		const coalescer = createNotificationCoalescer();
		const item: CoalesceItem = { itemKey: "new:/media/one.mkv", label: "one.mkv", group: "added" };

		const first = coalescer.coalesce("library_added:library-2", [item]);
		const second = coalescer.coalesce("library_added:library-2", [item]);

		expect(first).toEqual({ status: "single", item });
		expect(second).toEqual({ status: "suppressed" });
	});

	test("still reports a different item inside the quiet window", () => {
		const coalescer = createNotificationCoalescer();
		coalescer.coalesce("library_added:library-3", [{ itemKey: "new:a.mkv", label: "a.mkv" }]);

		const outcome = coalescer.coalesce("library_added:library-3", [{ itemKey: "new:b.mkv", label: "b.mkv" }]);

		expect(outcome).toEqual({ status: "single", item: { itemKey: "new:b.mkv", label: "b.mkv" } });
	});

	test("opens a new digest window after the quiet window elapses", () => {
		setSystemTime(new Date(1_000_000));
		const coalescer = createNotificationCoalescer();
		const items = additions(2);
		const first = coalescer.coalesce("library_added:library-4", items);
		expect(first.status).toBe("digest");

		setSystemTime(new Date(1_000_000 + 300_001));

		const second = coalescer.coalesce("library_added:library-4", items);

		expect(second).toEqual({
			status: "digest",
			count: 2,
			counts: { added: 2 },
			sample: ["title-0.mkv", "title-1.mkv"],
			itemKeys: ["/media/title-0.mkv", "/media/title-1.mkv"],
		});
	});

	test("keeps keys and per-key items bounded during a flood", () => {
		const coalescer = createNotificationCoalescer();
		const flood = Array.from({ length: 1_200 }, (_, index) => ({ itemKey: `item-${index}`, label: `item-${index}` }));

		const outcome = coalescer.coalesce("library_added:flood", flood);
		expect(outcome).toMatchObject({ status: "digest", count: 1_000 });
		expect(coalescer.itemCount("library_added:flood")).toBe(1_000);

		for (let index = 0; index < 200; index++) {
			coalescer.coalesce(`library_added:library-${index}`, [{ itemKey: `item-${index}`, label: `item-${index}` }]);
		}

		expect(coalescer.keyCount).toBe(64);
	});
});

describe("NotificationCoalescer per-key cap", () => {
	test("digests 999 fresh items below the one-thousand cap", () => {
		const coalescer = createNotificationCoalescer();

		const outcome = coalescer.coalesce("library_added:below-cap", additions(999));

		expect(outcome).toEqual({
			status: "digest",
			count: 999,
			counts: { added: 999 },
			sample: ["title-0.mkv", "title-1.mkv", "title-2.mkv", "title-3.mkv", "title-4.mkv"],
			itemKeys: additions(999).map((item) => item.itemKey),
		});
		expect(coalescer.itemCount("library_added:below-cap")).toBe(999);
	});

	test("digests 1000 fresh items at the one-thousand cap", () => {
		const coalescer = createNotificationCoalescer();

		const outcome = coalescer.coalesce("library_added:at-cap", additions(1000));

		expect(outcome).toEqual({
			status: "digest",
			count: 1000,
			counts: { added: 1000 },
			sample: ["title-0.mkv", "title-1.mkv", "title-2.mkv", "title-3.mkv", "title-4.mkv"],
			itemKeys: additions(1000).map((item) => item.itemKey),
		});
		expect(coalescer.itemCount("library_added:at-cap")).toBe(1000);
	});

	test("caps the digest at 1000 items when 1001 items are fresh", () => {
		const coalescer = createNotificationCoalescer();

		const outcome = coalescer.coalesce("library_added:over-cap", additions(1001));

		expect(outcome).toEqual({
			status: "digest",
			count: 1000,
			counts: { added: 1000 },
			sample: ["title-0.mkv", "title-1.mkv", "title-2.mkv", "title-3.mkv", "title-4.mkv"],
			itemKeys: additions(1000).map((item) => item.itemKey),
		});
		expect(coalescer.itemCount("library_added:over-cap")).toBe(1000);
	});
});

describe("NotificationCoalescer generator feeds", () => {
	test("stops pulling a generator feed once the per-key cap is reached", () => {
		const coalescer = createNotificationCoalescer();
		let pulled = 0;
		function* feed(): Generator<CoalesceItem> {
			for (let index = 0; index < 20_000; index++) {
				pulled++;
				yield { itemKey: `item-${index}`, label: `item-${index}`, group: "added" };
			}
		}

		const outcome = coalescer.coalesce("library_added:generator-cap", feed());

		expect(outcome).toEqual({
			status: "digest",
			count: 1000,
			counts: { added: 1000 },
			sample: ["item-0", "item-1", "item-2", "item-3", "item-4"],
			itemKeys: Array.from({ length: 1000 }, (_, index) => `item-${index}`),
		});
		// The 1001st pull is the first fresh item past the cap; the loop breaks on it.
		expect(pulled).toBe(1001);
		expect(coalescer.itemCount("library_added:generator-cap")).toBe(1000);
	});

	test("does not pull items past the cap after repeats fill the remaining room", () => {
		const coalescer = createNotificationCoalescer();
		const primed = Array.from({ length: 600 }, (_, index) => ({
			itemKey: `new:/media/prime-${index}.mkv`,
			label: `/media/prime-${index}.mkv`,
			group: "added",
		}));
		coalescer.coalesce("library_added:mixed-cap", primed);

		let pulled = 0;
		function* feed(): Generator<CoalesceItem> {
			for (const item of primed) {
				pulled++;
				yield item;
			}
			for (let index = 0; index < 500; index++) {
				pulled++;
				yield { itemKey: `new:/media/fresh-${index}.mkv`, label: `/media/fresh-${index}.mkv`, group: "added" };
			}
			for (let index = 0; index < 100; index++) {
				pulled++;
				yield { itemKey: `changed:changed-${index}`, label: `media:changed-${index}`, group: "changed" };
			}
		}

		const outcome = coalescer.coalesce("library_added:mixed-cap", feed());

		expect(outcome).toEqual({
			status: "digest",
			count: 400,
			counts: { added: 400 },
			sample: ["/media/fresh-0.mkv", "/media/fresh-1.mkv", "/media/fresh-2.mkv", "/media/fresh-3.mkv", "/media/fresh-4.mkv"],
			itemKeys: Array.from({ length: 400 }, (_, index) => `new:/media/fresh-${index}.mkv`),
		});
		// 600 repeats skipped, 400 fresh admitted, the 401st fresh breaks the loop:
		// the changed items behind it are never pulled.
		expect(pulled).toBe(1001);
		expect(coalescer.itemCount("library_added:mixed-cap")).toBe(1000);
	});

	test("consumes the whole feed when every item repeats below the cap", () => {
		const coalescer = createNotificationCoalescer();
		const repeated: CoalesceItem[] = [
			{ itemKey: "new:/media/a.mkv", label: "/media/a.mkv", group: "added" },
			{ itemKey: "new:/media/b.mkv", label: "/media/b.mkv", group: "added" },
		];
		coalescer.coalesce("library_added:all-repeats", repeated);

		let pulled = 0;
		function* feed(): Generator<CoalesceItem> {
			for (let round = 0; round < 10_000; round++) {
				for (const item of repeated) {
					pulled++;
					yield item;
				}
			}
		}

		const outcome = coalescer.coalesce("library_added:all-repeats", feed());

		expect(outcome).toEqual({ status: "suppressed" });
		expect(pulled).toBe(20_000);
		expect(coalescer.itemCount("library_added:all-repeats")).toBe(2);
	});
});

describe("NotificationCoalescer forgotten keys", () => {
	test("reports the same items again after their keys are forgotten following a failed delivery", () => {
		const coalescer = createNotificationCoalescer();
		const items = additions(2);

		const first = coalescer.coalesce("library_added:failed-delivery", items);
		expect(first.status).toBe("digest");
		if (first.status !== "digest") return;
		coalescer.forget("library_added:failed-delivery", first.itemKeys);

		const second = coalescer.coalesce("library_added:failed-delivery", items);

		expect(second).toEqual({
			status: "digest",
			count: 2,
			counts: { added: 2 },
			sample: ["title-0.mkv", "title-1.mkv"],
			itemKeys: ["/media/title-0.mkv", "/media/title-1.mkv"],
		});
	});

	test("keeps suppressing repeats when delivery succeeded and nothing was forgotten", () => {
		const coalescer = createNotificationCoalescer();
		const items = additions(2);
		coalescer.coalesce("library_added:delivered", items);

		expect(coalescer.coalesce("library_added:delivered", items)).toEqual({ status: "suppressed" });
	});

	test("forgetting a digest leaves keys delivered in an earlier window remembered", () => {
		const coalescer = createNotificationCoalescer();
		coalescer.coalesce("library_added:two-windows", [{ itemKey: "new:/media/old.mkv", label: "old.mkv", group: "added" }]);

		const second = coalescer.coalesce("library_added:two-windows", additions(2));
		expect(second.status).toBe("digest");
		if (second.status !== "digest") return;
		coalescer.forget("library_added:two-windows", second.itemKeys);

		expect(coalescer.coalesce("library_added:two-windows", [{ itemKey: "new:/media/old.mkv", label: "old.mkv", group: "added" }])).toEqual({
			status: "suppressed",
		});
		expect(coalescer.coalesce("library_added:two-windows", additions(2)).status).toBe("digest");
	});
});

describe("NotificationCoalescer quiet window", () => {
	test("opens a new window after the configured quiet interval", () => {
		setSystemTime(new Date(1_000_000));
		systemSettingsStore.setRuntimeValue("notifications.coalesceQuietWindowMs", 60_000);
		const coalescer = createNotificationCoalescer();
		const items = additions(2);

		expect(coalescer.coalesce("library_added:setting", items).status).toBe("digest");
		setSystemTime(new Date(1_000_000 + 30_001));
		expect(coalescer.coalesce("library_added:setting", items).status).toBe("suppressed");
		// Every call refreshes the window, so it elapses 60 s after the last one.
		setSystemTime(new Date(1_000_000 + 90_002));
		expect(coalescer.coalesce("library_added:setting", items).status).toBe("digest");
	});
});
