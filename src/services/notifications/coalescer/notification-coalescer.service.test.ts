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
