import { describe, expect, it, spyOn, test } from "bun:test";
import { getEventListeners } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { file, write } from "bun";
import { DomainError } from "./domain.errors";
import { createSemaphore, mapConcurrent, PromiseTimeoutError, raceWithAbort, runBounded, waitForFile } from "./promise.utils";

describe("runBounded", () => {
	test("throws the deadline error when the run never settles", async () => {
		const never = Promise.withResolvers<string>();
		let received: AbortSignal | undefined;

		const pending = runBounded({
			timeoutMs: 10,
			label: "slow probe",
			run: (signal) => {
				received = signal;
				return never.promise;
			},
		});

		await expect(pending).rejects.toBeInstanceOf(PromiseTimeoutError);
		expect(received?.aborted).toBe(true);
	});

	test("rejects with the caller's reason and keeps its cause", async () => {
		const controller = new AbortController();
		const cause = new Error("socket closed");
		const reason = new DomainError("internal", "caller left", { code: "call.aborted", cause });
		const never = Promise.withResolvers<string>();
		let received: AbortSignal | undefined;

		const pending = runBounded({
			signal: controller.signal,
			timeoutMs: 10_000,
			label: "call",
			run: (signal) => {
				received = signal;
				return never.promise;
			},
		});
		controller.abort(reason);

		await expect(pending).rejects.toBe(reason);
		expect(received?.reason).toBe(reason);
		expect(reason.cause).toBe(cause);
	});

	test("rejects before running when the caller is already aborted", async () => {
		const controller = new AbortController();
		const reason = new Error("gone");
		controller.abort(reason);
		let runs = 0;

		await expect(
			runBounded({
				signal: controller.signal,
				timeoutMs: 1000,
				label: "call",
				run: () => {
					runs++;
					return "value";
				},
			}),
		).rejects.toBe(reason);
		expect(runs).toBe(0);
	});

	test("returns the run's value and releases its listener and timer", async () => {
		let received!: AbortSignal;
		const clear = spyOn(globalThis, "clearTimeout");
		try {
			const result = await runBounded({
				timeoutMs: 10_000,
				label: "read",
				run: (signal) => {
					received = signal;
					return "value";
				},
			});

			expect(result).toBe("value");
			expect(getEventListeners(received, "abort")).toHaveLength(0);
			expect(clear).toHaveBeenCalled();
		} finally {
			clear.mockRestore();
		}
	});

	test("preserves the original rejection and its cause", async () => {
		const cause = new Error("disk read failed");
		const failure = new DomainError("internal", "cannot read", { code: "storage.read_failed", cause });

		await expect(
			runBounded({
				timeoutMs: 1000,
				label: "read",
				run: () => {
					throw failure;
				},
			}),
		).rejects.toBe(failure);
		expect(failure.cause).toBe(cause);
	});
});

describe("mapConcurrent", () => {
	it("preserves order while enforcing the concurrency limit", async () => {
		let active = 0;
		let maxActive = 0;

		const result = await mapConcurrent([30, 10, 20, 5], 2, async (delay) => {
			active++;
			maxActive = Math.max(maxActive, active);
			await Bun.sleep(delay);
			active--;

			return delay;
		});

		expect(result).toEqual([30, 10, 20, 5]);
		expect(maxActive).toBe(2);
	});

	it("rejects an invalid concurrency value", async () => {
		await expect(mapConcurrent([1], 0, async (value) => value)).rejects.toMatchObject({
			category: "internal",
			code: "concurrency.invalid",
		});
	});
});

describe("waitForFile", () => {
	it("resolves immediately if file already exists", async () => {
		const tempPath = join(tmpdir(), `reelvault-test-waitforfile-exists-${Date.now()}.txt`);
		await write(tempPath, "hello");
		try {
			await expect(waitForFile(tempPath, 1000)).resolves.toBeUndefined();
		} finally {
			await file(tempPath)
				.delete()
				.catch(() => {
					// nothing to clean up
				});
		}
	});

	it("resolves when file is written asynchronously", async () => {
		const tempPath = join(tmpdir(), `reelvault-test-waitforfile-async-${Date.now()}.txt`);
		try {
			const waitPromise = waitForFile(tempPath, 2000, 50);
			await Bun.sleep(50);
			await write(tempPath, "created");
			await expect(waitPromise).resolves.toBeUndefined();
		} finally {
			await file(tempPath)
				.delete()
				.catch(() => {
					// nothing to clean up
				});
		}
	});

	it("rejects when file does not appear within timeout", async () => {
		const nonExistentPath = join(tmpdir(), `reelvault-test-nonexistent-${Date.now()}.txt`);
		await expect(waitForFile(nonExistentPath, 100, 20)).rejects.toMatchObject({
			category: "timeout",
			code: "file.wait_timeout",
		});
	});
});

describe("waitForFile abort support", () => {
	it("rejects with the abort reason when the signal is already aborted", async () => {
		const controller = new AbortController();
		const reason = new Error("Cancelled before the wait");
		controller.abort(reason);

		await expect(waitForFile(join(tmpdir(), `reelvault-test-aborted-${Date.now()}.txt`), 1000, 20, controller.signal)).rejects.toBe(reason);
	});

	it("rejects with the abort reason when the signal aborts mid-wait", async () => {
		const controller = new AbortController();
		const reason = new Error("Cancelled mid-wait");
		const tempPath = join(tmpdir(), `reelvault-test-abort-midwait-${Date.now()}.txt`);

		const waitPromise = waitForFile(tempPath, 10_000, 20, controller.signal);
		await Bun.sleep(20);
		controller.abort(reason);

		// Identity: a timeout or the file appearing would settle the wait with a different outcome.
		await expect(waitPromise).rejects.toBe(reason);
	});

	it("resolves normally when no signal is aborted", async () => {
		const tempPath = join(tmpdir(), `reelvault-test-abort-unaffected-${Date.now()}.txt`);
		try {
			const waitPromise = waitForFile(tempPath, 2000, 20);
			await Bun.sleep(20);
			await write(tempPath, "created");
			await expect(waitPromise).resolves.toBeUndefined();
		} finally {
			await file(tempPath)
				.delete()
				.catch(() => {
					// nothing to clean up
				});
		}
	});
});

describe("raceWithAbort abort handling", () => {
	test("detaches the abort listener once the probe settles", async () => {
		const controller = new AbortController();

		await expect(raceWithAbort(Promise.resolve("probed"), controller.signal)).resolves.toBe("probed");
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	});

	test("rejects with the abort reason and detaches the listener", async () => {
		const controller = new AbortController();
		const probe = Promise.withResolvers<string>();
		const racing = raceWithAbort(probe.promise, controller.signal);

		const cancelled = new Error("cancelled");
		controller.abort(cancelled);
		await expect(racing).rejects.toBe(cancelled);
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);

		// A shared probe keeps running after one follower aborts — resolving late
		// must not throw into the void.
		probe.resolve("late");
	});

	test("rejects immediately when the signal is already aborted", async () => {
		const controller = new AbortController();
		const gone = new Error("already gone");
		controller.abort(gone);

		await expect(raceWithAbort(Promise.resolve("probed"), controller.signal)).rejects.toBe(gone);
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	});
});

describe("createSemaphore", () => {
	test("enforces concurrency limit", async () => {
		const sem = createSemaphore(2);
		expect(sem.activeCount).toBe(0);

		await sem.acquire();
		await sem.acquire();
		expect(sem.activeCount).toBe(2);

		let thirdAcquired = false;
		const third = sem.acquire().then(() => {
			thirdAcquired = true;
		});

		expect(thirdAcquired).toBe(false);

		sem.release();
		await third;
		expect(thirdAcquired).toBe(true);
		expect(sem.activeCount).toBe(2);

		sem.release();
		sem.release();
		expect(sem.activeCount).toBe(0);
	});

	test("rejects immediately when signal is already aborted", async () => {
		const sem = createSemaphore(1);
		const controller = new AbortController();
		const reason = new Error("Pre-aborted");
		controller.abort(reason);

		await expect(sem.acquire(controller.signal)).rejects.toBe(reason);
		expect(sem.activeCount).toBe(0);
	});

	test("rejects and unblocks queue when signal aborts while waiting", async () => {
		const sem = createSemaphore(1);
		await sem.acquire();

		const controller = new AbortController();
		const queued = sem.acquire(controller.signal);

		const cancelled = new Error("Cancelled while waiting");
		controller.abort(cancelled);
		await expect(queued).rejects.toBe(cancelled);

		// The slot freed by release goes to a subsequent acquire, not the aborted one
		let nextAcquired = false;
		const next = sem.acquire().then(() => {
			nextAcquired = true;
		});

		sem.release();
		await next;
		expect(nextAcquired).toBe(true);
		sem.release();
	});

	test("run executes and releases cleanly", async () => {
		const boom = new Error("Boom");
		const sem = createSemaphore(1);
		const result = await sem.run(() => {
			expect(sem.activeCount).toBe(1);

			return 42;
		});
		expect(result).toBe(42);
		expect(sem.activeCount).toBe(0);

		await expect(
			sem.run(() => {
				throw boom;
			}),
		).rejects.toBe(boom);
		expect(sem.activeCount).toBe(0);
	});
});
