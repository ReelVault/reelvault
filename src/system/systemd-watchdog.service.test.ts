import { describe, expect, test } from "bun:test";

import { runSystemdNotify, SystemdWatchdogService, watchdogBackoffMs, watchdogIntervalMs } from "./systemd-watchdog.service";

describe("watchdogIntervalMs", () => {
	test("sends the heartbeat at half the configured window", () => {
		expect(watchdogIntervalMs(60_000_000)).toBe(30_000);
	});

	test("caps a long window at the maximum interval", () => {
		expect(watchdogIntervalMs(300_000_000)).toBe(30_000);
	});

	test("keeps a short window from spinning", () => {
		expect(watchdogIntervalMs(2_000_000)).toBe(1_000);
	});

	test("stays off when WatchdogSec is absent", () => {
		expect(watchdogIntervalMs(0)).toBe(0);
		expect(watchdogIntervalMs(Number.NaN)).toBe(0);
	});
});

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;

		await Bun.sleep(1);
	}

	return predicate();
}

/** A watchdog whose notifier follows a per-attempt script: `outcomes[i]` is whether heartbeat attempt `i` succeeds; the last entry repeats. */
function createWatchdog(outcomes: readonly boolean[]) {
	let watchdogAttempts = 0;
	const service = new SystemdWatchdogService({
		socketPath: "/run/systemd/notify",
		intervalMs: 5,
		command: "/fake/systemd-notify",
		runNotify: (_command, args) => {
			if (args[0] !== "--watchdog") return Promise.resolve();

			const outcome = outcomes[Math.min(watchdogAttempts, outcomes.length - 1)] ?? true;
			watchdogAttempts += 1;

			return outcome ? Promise.resolve() : Promise.reject(new Error("transient notify failure"));
		},
	});

	return { service, watchdogAttempts: () => watchdogAttempts };
}

describe("systemd watchdog failure tolerance", () => {
	test("keeps sending heartbeats after one transient failure", async () => {
		const { service, watchdogAttempts } = createWatchdog([false, true]);
		service.start();
		try {
			expect(await waitUntil(() => watchdogAttempts() >= 2)).toBeTrue();
			expect(service.isArmed).toBeTrue();
		} finally {
			await service.stop();
		}
	});

	test("disables itself after three consecutive failed heartbeats and stops sending", async () => {
		const { service, watchdogAttempts } = createWatchdog([false]);
		service.start();
		try {
			expect(await waitUntil(() => !service.isArmed)).toBeTrue();
			expect(watchdogAttempts()).toBe(3);

			await Bun.sleep(30);

			expect(watchdogAttempts()).toBe(3);
		} finally {
			await service.stop();
		}
	});

	test("a successful heartbeat between failures resets the consecutive failure count", async () => {
		const { service, watchdogAttempts } = createWatchdog([false, false, true, false, false, false]);
		service.start();
		try {
			expect(await waitUntil(() => watchdogAttempts() >= 5)).toBeTrue();
			expect(service.isArmed).toBeTrue();
			expect(await waitUntil(() => !service.isArmed)).toBeTrue();
			expect(watchdogAttempts()).toBe(6);
		} finally {
			await service.stop();
		}
	});
});

describe("runSystemdNotify", () => {
	test("resolves when the notify command exits successfully", async () => {
		await expect(runSystemdNotify("true", ["--watchdog"])).resolves.toBeUndefined();
	});

	test("rejects with the exit code when the notify command fails", async () => {
		await expect(runSystemdNotify("false", ["--watchdog"])).rejects.toMatchObject({
			category: "internal",
			code: "internal",
			params: { exitCode: 1 },
		});
	});
});

describe("systemd watchdog shutdown", () => {
	test("sends --stopping after a heartbeat that is still in flight when stop begins", async () => {
		const sent: string[] = [];
		let releaseHeartbeat: () => void = () => {
			// Replaced by the gate promise's resolver below.
		};
		const heartbeatGate = new Promise<void>((resolve) => {
			releaseHeartbeat = resolve;
		});
		let heartbeatStarted = false;
		const service = new SystemdWatchdogService({
			socketPath: "/run/systemd/notify",
			intervalMs: 5,
			command: "/fake/systemd-notify",
			runNotify: (_command, args) => {
				sent.push(args[0] ?? "");
				if (args[0] === "--watchdog" && !heartbeatStarted) {
					heartbeatStarted = true;

					return heartbeatGate;
				}

				return Promise.resolve();
			},
		});
		service.start();
		try {
			expect(await waitUntil(() => heartbeatStarted)).toBeTrue();

			let stopResolved = false;
			const stopping = service.stop().then(() => {
				stopResolved = true;
			});
			await Bun.sleep(20);
			expect(stopResolved).toBeFalse();

			releaseHeartbeat();
			await stopping;

			expect(stopResolved).toBeTrue();
			expect(sent).toEqual(["--ready", "--watchdog", "--stopping"]);
		} finally {
			releaseHeartbeat();
			await service.stop();
		}
	});
});

describe("watchdogBackoffMs", () => {
	test("doubles the interval per consecutive failure, capped at the maximum", () => {
		expect(watchdogBackoffMs(1_000, 0)).toBe(1_000);
		expect(watchdogBackoffMs(1_000, 1)).toBe(2_000);
		expect(watchdogBackoffMs(1_000, 2)).toBe(4_000);
		expect(watchdogBackoffMs(1_000, 10)).toBe(30_000);
	});

	test("caps the backoff at the configured watchdog window so heartbeats never outlast it", () => {
		expect(watchdogBackoffMs(10_000, 2, 20_000)).toBe(20_000);
		expect(watchdogBackoffMs(10_000, 1, 20_000)).toBe(20_000);
	});

	test("keeps the maximum cap when the configured window is wider or absent", () => {
		expect(watchdogBackoffMs(1_000, 10, 300_000)).toBe(30_000);
		expect(watchdogBackoffMs(10_000, 2)).toBe(30_000);
		expect(watchdogBackoffMs(10_000, 2, Number.NaN)).toBe(30_000);
	});
});
