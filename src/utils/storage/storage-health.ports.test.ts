import { afterEach, describe, expect, test } from "bun:test";

import { PromiseTimeoutError } from "@/utils/async/promise.utils";

import { registerStorageHealthPort, type StorageFailureReason, type StorageHealthPort, withStorageHealth } from "./storage-health.ports";

const ROOT = "/mnt/bad";
const FILE = "/mnt/bad/movie.mkv";

interface FakeHealth {
	port: StorageHealthPort;
	failures: Array<{ path: string; reason: StorageFailureReason }>;
	degrade(): void;
	advance(ms: number): void;
	readonly successes: number;
}

function fakeHealth(degraded: boolean): FakeHealth {
	let isDegraded = degraded;
	let now = 1_000_000;
	let successes = 0;
	const failures: Array<{ path: string; reason: StorageFailureReason }> = [];
	const port: StorageHealthPort = {
		getRootForPath: () => ROOT,
		isRootDegraded: () => isDegraded,
		recordFailure: (path, reason) => {
			failures.push({ path, reason });
		},
		recordSuccess: () => {
			isDegraded = false;
			successes++;
		},
		now: () => now,
	};

	return {
		port,
		failures,
		degrade() {
			isDegraded = true;
		},
		advance(ms) {
			now += ms;
		},
		get successes() {
			return successes;
		},
	};
}

afterEach(() => {
	registerStorageHealthPort(undefined);
});

describe("bounded filesystem operations with a degraded root", () => {
	test("reports storage.unavailable with a leaf-only root when the recovery probe fails", async () => {
		const health = fakeHealth(true);
		registerStorageHealthPort(health.port);
		const targets: string[] = [];

		await expect(
			withStorageHealth(FILE, (target) => {
				targets.push(target);
				return Promise.reject(new Error("mount is dead"));
			}),
		).rejects.toMatchObject({ category: "internal", code: "storage.unavailable", params: { root: "bad" } });
		expect(targets).toEqual([ROOT]);
	});

	test("allows one recovery stat per interval while the other calls fail fast", async () => {
		const health = fakeHealth(true);
		registerStorageHealthPort(health.port);
		let maxInFlight = 0;
		let inFlight = 0;
		const targets: string[] = [];
		const run = async (target: string): Promise<string> => {
			targets.push(target);
			inFlight++;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await Bun.sleep(2);
			inFlight--;

			return "read";
		};

		const results = await Promise.allSettled(Array.from({ length: 8 }, () => withStorageHealth(FILE, run)));

		expect(results.filter((result) => result.status === "rejected")).toHaveLength(7);
		expect(maxInFlight).toBe(1);
		expect(targets).toEqual([ROOT, FILE]);
		expect(health.successes).toBe(1);
	});

	test("keeps the root degraded after a failed probe and clears it after a later successful one", async () => {
		const health = fakeHealth(true);
		registerStorageHealthPort(health.port);
		let ordinaryRuns = 0;

		await expect(
			withStorageHealth(FILE, (target) => {
				if (target === ROOT) return Promise.reject(new Error("mount is still dead"));

				ordinaryRuns++;
				return Promise.resolve("read");
			}),
		).rejects.toMatchObject({ category: "internal", code: "storage.unavailable" });

		expect(health.failures).toEqual([{ path: ROOT, reason: "io_error" }]);
		expect(health.successes).toBe(0);
		await expect(
			withStorageHealth(FILE, () => {
				ordinaryRuns++;
				return Promise.resolve("read");
			}),
		).rejects.toMatchObject({ code: "storage.unavailable" });
		expect(ordinaryRuns).toBe(0);

		health.advance(60_000);
		await expect(withStorageHealth(FILE, async () => "read")).resolves.toBe("read");
		expect(health.successes).toBe(1);
		await expect(withStorageHealth(FILE, async () => "read")).resolves.toBe("read");
	});

	test("records a timed-out operation as read_timeout and propagates the original error", async () => {
		const health = fakeHealth(false);
		registerStorageHealthPort(health.port);
		const timeout = new PromiseTimeoutError("stat exceeded 15000ms timeout");

		await expect(withStorageHealth(FILE, () => Promise.reject(timeout))).rejects.toBe(timeout);
		expect(health.failures).toEqual([{ path: FILE, reason: "read_timeout" }]);
	});

	test("does not record a missing file as a storage failure", async () => {
		const health = fakeHealth(false);
		registerStorageHealthPort(health.port);

		await expect(
			withStorageHealth(FILE, () => Promise.reject(Object.assign(new Error("no such file"), { code: "ENOENT" }))),
		).rejects.toMatchObject({ code: "ENOENT" });
		expect(health.failures).toEqual([]);
	});
});

describe("bounded filesystem operations with a root-based degradation check", () => {
	test("probes the already-resolved root when the port checks degradation by root", async () => {
		const failures: Array<{ path: string; reason: StorageFailureReason }> = [];
		const targets: string[] = [];
		let successes = 0;
		const port: StorageHealthPort = {
			getRootForPath: () => ROOT,
			// The path-based check disagrees with the root-based one; the root
			// resolved above is the one the guarded operation must probe.
			isRootDegraded: () => false,
			isRootDegradedForRoot: (root) => root === ROOT,
			recordFailure: (path, reason) => {
				failures.push({ path, reason });
			},
			recordSuccess: () => {
				successes++;
			},
			now: () => 1_000_000,
		};
		registerStorageHealthPort(port);

		await expect(
			withStorageHealth(FILE, (target) => {
				targets.push(target);
				if (target === ROOT) return Promise.reject(new Error("mount is dead"));

				return Promise.resolve("read");
			}),
		).rejects.toMatchObject({ category: "internal", code: "storage.unavailable", params: { root: "bad" } });
		expect(targets).toEqual([ROOT]);
		expect(failures).toEqual([{ path: ROOT, reason: "io_error" }]);
		expect(successes).toBe(0);
	});
});
