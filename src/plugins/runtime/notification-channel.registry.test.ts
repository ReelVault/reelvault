import { afterEach, describe, expect, setSystemTime, test } from "bun:test";

import type { OutgoingNotification, PluginNotificationChannel } from "@reelvault/sdk/plugin";

import { systemSettingsStore } from "@/config/system-settings.store";
import { notificationChannelLimiter } from "@/services/notifications/delivery/notification-channel.limiter";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { waitFor } from "../../../tests/helpers/wait.helper";
import {
	dispatchNotificationToChannels,
	hasNotificationChannels,
	onNotificationChannelFailure,
	registerNotificationChannel,
} from "./notification-channel.registry";

function channel(id: string, calls: OutgoingNotification[], failure?: Error) {
	return {
		id,
		deliver: (notification: OutgoingNotification) => {
			calls.push(notification);
			if (failure) return Promise.reject(failure);

			return Promise.resolve();
		},
	};
}

const sample = { id: "n-1", userId: "u-1", type: "test", title: "Hello" } as const;

/** The registry is process-wide: keep every unsubscribe so one test cannot leak channels into the next. */
const unsubscribers: Array<() => void> = [];

function registerChannel(pluginId: string, pluginChannel: PluginNotificationChannel): () => void {
	const unsubscribe = registerNotificationChannel(pluginId, pluginChannel);
	unsubscribers.push(unsubscribe);

	return unsubscribe;
}

const stubs: Array<{ restore(): void }> = [];

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	for (const unsubscribe of unsubscribers.splice(0).toReversed()) unsubscribe();
	systemSettingsStore.clearRuntimeValues();
	notificationChannelLimiter.clear();
	setSystemTime();
});

describe("notification channel registry", () => {
	test("reports a channel only while one is registered", () => {
		expect(hasNotificationChannels()).toBeFalse();

		const stop = registerChannel("plugin-gate", channel("c1", []));
		expect(hasNotificationChannels()).toBeTrue();

		stop();
		expect(hasNotificationChannels()).toBeFalse();
	});

	test("dispatches to every registered channel with an isolated payload", async () => {
		const seen: OutgoingNotification[] = [];
		registerChannel("plugin-a", {
			id: "mutator",
			deliver: (notification) => {
				notification.title = "Changed by a channel";

				return Promise.resolve();
			},
		});
		registerChannel("plugin-b", channel("c1", seen));

		await dispatchNotificationToChannels({ ...sample });

		expect(seen).toHaveLength(1);
		expect(seen[0]?.id).toBe("n-1");
		expect(seen[0]?.title).toBe("Hello");
	});

	test("one failing channel does not block the others", async () => {
		const okSeen: OutgoingNotification[] = [];
		const failing: OutgoingNotification[] = [];
		registerChannel("plugin-a", channel("broken", failing, new Error("network down")));
		registerChannel("plugin-b", channel("working", okSeen));

		await dispatchNotificationToChannels({ ...sample });

		expect(failing).toHaveLength(1);
		expect(okSeen).toHaveLength(1);
	});

	test("unsubscribing a plugin's channels leaves other plugins delivering", async () => {
		const seen: OutgoingNotification[] = [];
		const stopFirst = registerChannel("plugin-a", channel("c1", seen));
		const stopSecond = registerChannel("plugin-a", channel("c2", seen));
		registerChannel("plugin-b", channel("c3", seen));

		stopFirst();
		stopSecond();
		await dispatchNotificationToChannels({ ...sample });

		expect(seen).toHaveLength(1);
	});

	test("a slow channel does not hold up the channels after it", async () => {
		const order: string[] = [];
		let releaseSlow!: () => void;
		const slowGate = new Promise<void>((resolve) => {
			releaseSlow = resolve;
		});
		const slow = {
			id: "slow",
			deliver: async () => {
				await slowGate;
				order.push("slow");
			},
		};
		const fast = {
			id: "fast",
			deliver: () => {
				order.push("fast");

				return Promise.resolve();
			},
		};
		registerChannel("plugin-slow", slow);
		registerChannel("plugin-fast", fast);

		const dispatched = dispatchNotificationToChannels({ ...sample });
		// Dispatch must reach the fast channel and let it finish while the slow one is still held.
		await waitFor(() => order.includes("fast"));
		expect(order).toEqual(["fast"]);

		releaseSlow();
		await dispatched;
		expect(order).toEqual(["fast", "slow"]);
	});
});

describe("notification channel registration changes", () => {
	test("a channel registered between dispatches joins the next dispatch", async () => {
		const calls: string[] = [];
		registerChannel("plugin-first", {
			id: "first",
			deliver: (notification) => {
				calls.push(`first:${notification.id}`);

				return Promise.resolve();
			},
		});

		await dispatchNotificationToChannels({ ...sample });
		registerChannel("plugin-second", {
			id: "second",
			deliver: (notification) => {
				calls.push(`second:${notification.id}`);

				return Promise.resolve();
			},
		});
		await dispatchNotificationToChannels({ ...sample, id: "n-2" });
		await dispatchNotificationToChannels({ ...sample, id: "n-3" });

		expect(calls).toEqual(["first:n-1", "first:n-2", "second:n-2", "first:n-3", "second:n-3"]);
	});

	test("a channel registered during a dispatch receives the next notification, not the current one", async () => {
		const calls: string[] = [];
		let added = false;
		registerChannel("plugin-mid-a", {
			id: "a",
			deliver: (notification) => {
				calls.push(`a:${notification.id}`);
				if (!added) {
					added = true;
					registerChannel("plugin-mid-b", {
						id: "b",
						deliver: (next) => {
							calls.push(`b:${next.id}`);

							return Promise.resolve();
						},
					});
				}

				return Promise.resolve();
			},
		});

		await dispatchNotificationToChannels({ ...sample });
		expect(calls).toEqual(["a:n-1"]);

		await dispatchNotificationToChannels({ ...sample, id: "n-2" });
		expect(calls).toEqual(["a:n-1", "a:n-2", "b:n-2"]);
	});

	test("a channel unregistered during a dispatch still receives that notification and no later one", async () => {
		const calls: string[] = [];
		let removed = false;
		let stopB: () => void = () => undefined;
		registerChannel("plugin-gone-a", {
			id: "a",
			deliver: (notification) => {
				calls.push(`a:${notification.id}`);
				if (!removed) {
					removed = true;
					stopB();
				}

				return Promise.resolve();
			},
		});
		stopB = registerChannel("plugin-gone-b", {
			id: "b",
			deliver: (notification) => {
				calls.push(`b:${notification.id}`);

				return Promise.resolve();
			},
		});
		registerChannel("plugin-gone-c", {
			id: "c",
			deliver: (notification) => {
				calls.push(`c:${notification.id}`);

				return Promise.resolve();
			},
		});

		await dispatchNotificationToChannels({ ...sample });
		expect(calls).toEqual(["a:n-1", "b:n-1", "c:n-1"]);

		await dispatchNotificationToChannels({ ...sample, id: "n-2" });
		expect(calls).toEqual(["a:n-1", "b:n-1", "c:n-1", "a:n-2", "c:n-2"]);
	});

	test("a re-registered channel name delivers to the new channel after the channels registered meanwhile", async () => {
		const calls: string[] = [];
		const named = (label: string): PluginNotificationChannel => ({
			id: "same",
			deliver: (notification) => {
				calls.push(`${label}:${notification.id}`);

				return Promise.resolve();
			},
		});
		const stopFirst = registerChannel("plugin-reuse", named("v1"));
		registerChannel("plugin-reuse-x", {
			id: "x",
			deliver: (notification) => {
				calls.push(`x:${notification.id}`);

				return Promise.resolve();
			},
		});

		await dispatchNotificationToChannels({ ...sample });
		stopFirst();
		registerChannel("plugin-reuse", named("v2"));
		await dispatchNotificationToChannels({ ...sample, id: "n-2" });
		await dispatchNotificationToChannels({ ...sample, id: "n-3" });

		expect(calls).toEqual(["v1:n-1", "x:n-1", "x:n-2", "v2:n-2", "x:n-3", "v2:n-3"]);
	});
});

describe("notification channel hourly limits", () => {
	test("drops a channel delivery once its hourly budget is spent", async () => {
		systemSettingsStore.setRuntimeValue("notifications.channelLimitPerHour", 1);
		const seen: OutgoingNotification[] = [];
		registerChannel("plugin-budget", channel("limited", seen));

		await dispatchNotificationToChannels({ ...sample, id: "n-1" });
		await dispatchNotificationToChannels({ ...sample, id: "n-2" });

		expect(seen.map((notification) => notification.id)).toEqual(["n-1"]);
	});

	test("lets critical notifications bypass the hourly channel limit", async () => {
		systemSettingsStore.setRuntimeValue("notifications.channelLimitPerHour", 1);
		const seen: OutgoingNotification[] = [];
		registerChannel("plugin-critical", channel("limited", seen));

		await dispatchNotificationToChannels({ ...sample, id: "n-1" });
		await dispatchNotificationToChannels({ ...sample, id: "n-2", type: "backup_stale" });
		await dispatchNotificationToChannels({ ...sample, id: "n-3", type: "security_alert" });

		expect(seen.map((notification) => notification.id)).toEqual(["n-1", "n-2", "n-3"]);
	});

	test("sends one digest for dropped deliveries when the budget resets", async () => {
		systemSettingsStore.setRuntimeValue("notifications.channelLimitPerHour", 1);
		const seen: OutgoingNotification[] = [];
		registerChannel("plugin-budget", channel("limited", seen));
		setSystemTime(new Date(2026, 0, 1, 12, 0));

		await dispatchNotificationToChannels({ ...sample, id: "n-1" });
		await dispatchNotificationToChannels({ ...sample, id: "n-2", title: "Suppressed" });
		setSystemTime(new Date(2026, 0, 1, 13, 0, 1));
		await dispatchNotificationToChannels({ ...sample, id: "n-3" });

		expect(seen.map((notification) => notification.id)).toEqual(["n-1", "n-3:digest", "n-3"]);
		expect(seen[1]).toMatchObject({
			type: "notification_digest",
			data: { code: "notification.channel.digest", count: 1, sample: ["Suppressed"] },
		});
	});
});

describe("notification channel failure reporting", () => {
	test("rejects a duplicate channel id instead of silently overwriting it", () => {
		const seen: OutgoingNotification[] = [];
		registerChannel("plugin-a", channel("c1", seen));

		expect(() => registerChannel("plugin-a", channel("c1", seen))).toThrow(
			expect.objectContaining({
				category: "conflict",
				code: "plugin.notification_channel.duplicate",
				params: { pluginId: "plugin-a", channelId: "c1" },
			}),
		);
	});

	test("reports a channel once per failing streak and again after it recovers", async () => {
		let healthy = false;
		const flaky = {
			id: "webhook",
			deliver: () => (healthy ? Promise.resolve() : Promise.reject(new Error("503 from endpoint"))),
		};
		registerChannel("plugin-streak", flaky);
		const reports: Array<{ pluginId: string; channelId: string }> = [];
		const stop = onNotificationChannelFailure((failure) => reports.push({ pluginId: failure.pluginId, channelId: failure.channelId }));

		try {
			await dispatchNotificationToChannels(sample);
			await dispatchNotificationToChannels(sample);
			expect(reports).toEqual([{ pluginId: "plugin-streak", channelId: "webhook" }]);

			healthy = true;
			await dispatchNotificationToChannels(sample);
			expect(reports).toHaveLength(1);

			healthy = false;
			await dispatchNotificationToChannels(sample);
			expect(reports).toHaveLength(2);
		} finally {
			stop();
		}
	});

	test("a limiter failure in one channel does not reject the dispatch or block the other channel", async () => {
		const failure = new Error("limiter unavailable");
		stubs.push(
			stubMethod(notificationChannelLimiter, "decide", (key: string) => {
				if (key === "plugin-limiter-broken:broken") throw failure;

				return { allowed: true, digest: null };
			}),
		);
		const brokenSeen: OutgoingNotification[] = [];
		const okSeen: OutgoingNotification[] = [];
		registerChannel("plugin-limiter-broken", channel("broken", brokenSeen));
		registerChannel("plugin-limiter-ok", channel("working", okSeen));
		const reports: Array<{ pluginId: string; channelId: string; message: string }> = [];
		const stop = onNotificationChannelFailure((report) =>
			reports.push({ pluginId: report.pluginId, channelId: report.channelId, message: report.message }),
		);

		try {
			await expect(dispatchNotificationToChannels({ ...sample })).resolves.toBeUndefined();
		} finally {
			stop();
		}

		expect(brokenSeen).toHaveLength(0);
		expect(okSeen.map((notification) => notification.id)).toEqual(["n-1"]);
		expect(reports).toEqual([{ pluginId: "plugin-limiter-broken", channelId: "broken", message: "limiter unavailable" }]);
	});

	test("a setting read failure in one channel does not reject the dispatch or block the other channel", async () => {
		const failure = new Error("settings unavailable");
		const realGet = systemSettingsStore.get.bind(systemSettingsStore);
		let reads = 0;
		stubs.push(
			stubMethod(systemSettingsStore, "get", (key: string) => {
				reads++;
				if (reads === 1) throw failure;

				return realGet(key);
			}),
		);
		const brokenSeen: OutgoingNotification[] = [];
		const okSeen: OutgoingNotification[] = [];
		registerChannel("plugin-settings-broken", channel("broken", brokenSeen));
		registerChannel("plugin-settings-ok", channel("working", okSeen));
		const reports: Array<{ pluginId: string; channelId: string; message: string }> = [];
		const stop = onNotificationChannelFailure((report) =>
			reports.push({ pluginId: report.pluginId, channelId: report.channelId, message: report.message }),
		);

		try {
			await expect(dispatchNotificationToChannels({ ...sample })).resolves.toBeUndefined();
		} finally {
			stop();
		}

		expect(brokenSeen).toHaveLength(0);
		expect(okSeen.map((notification) => notification.id)).toEqual(["n-1"]);
		expect(reports).toEqual([{ pluginId: "plugin-settings-broken", channelId: "broken", message: "settings unavailable" }]);
	});

	test("removing a failure listener stops later failure reports", async () => {
		const reports: Array<{ pluginId: string; channelId: string }> = [];
		const stop = onNotificationChannelFailure((failure) => reports.push({ pluginId: failure.pluginId, channelId: failure.channelId }));
		registerChannel("plugin-listener-cleanup", channel("cleanup", [], new Error("endpoint down")));

		try {
			stop();
			await dispatchNotificationToChannels({ ...sample });
			expect(reports).toEqual([]);
		} finally {
			stop();
		}
	});
});
