import { afterEach, describe, expect, it, spyOn, test } from "bun:test";
import { getEventListeners } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type BunFile, file, write } from "bun";

import { checkPropertyAsync, custom } from "../../../tests/helpers/property.helper";
import { CancellationError } from "./cancellation.utils";
import { createSemaphore, mapConcurrent, PromiseTimeoutError, raceWithAbort, waitForFile, withTimeoutIfThenable } from "./promise.utils";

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

	it("keeps the mapper's rejection for a single item", async () => {
		const failure = new Error("single item failed");

		await expect(mapConcurrent([7], 4, () => Promise.reject(failure))).rejects.toBe(failure);
	});

	it("refuses a single item on an aborted signal without calling the mapper", async () => {
		const controller = new AbortController();
		const reason = new Error("aborted before the single item");
		controller.abort(reason);
		let calls = 0;

		await expect(
			mapConcurrent(
				[7],
				4,
				(value) => {
					calls++;
					return Promise.resolve(value);
				},
				controller.signal,
			),
		).rejects.toBe(reason);
		expect(calls).toBe(0);
	});

	it("maps every item once, in order, at exactly the allowed concurrency", async () => {
		await checkPropertyAsync(
			custom((random) => ({
				items: Array.from({ length: Math.floor(random() * 40) }, (_, index) => index),
				concurrency: 1 + Math.floor(random() * 8),
			})),
			async ({ items, concurrency }) => {
				let active = 0;
				let maxActive = 0;
				const callsPerIndex = new Map<number, number>();

				const result = await mapConcurrent(items, concurrency, async (item, index) => {
					expect(items[index]).toBe(item);
					callsPerIndex.set(index, (callsPerIndex.get(index) ?? 0) + 1);
					active++;
					maxActive = Math.max(maxActive, active);
					await Promise.resolve();
					active--;

					return item * 2;
				});

				expect(maxActive).toBe(Math.min(concurrency, items.length));
				expect(result).toEqual(items.map((item) => item * 2));
				expect(callsPerIndex.size).toBe(items.length);
				for (const calls of callsPerIndex.values()) expect(calls).toBe(1);
			},
		);
	});
});

describe("mapConcurrent first rejection", () => {
	it("starts no new items after the first rejection", async () => {
		const failure = new Error("item failed");
		const started: number[] = [];

		await expect(
			mapConcurrent([0, 1, 2, 3, 4], 2, (item) => {
				started.push(item);

				return item === 0 ? Promise.reject(failure) : Promise.resolve(item);
			}),
		).rejects.toBe(failure);

		expect(started).toEqual([0, 1]);
	});

	it("lets an already-running item finish after a sibling rejection", async () => {
		const failure = new Error("item failed");
		const gate = Promise.withResolvers<void>();
		const finished = Promise.withResolvers<void>();
		const started: number[] = [];
		const completed: number[] = [];

		const mapping = mapConcurrent([0, 1, 2, 3], 2, async (item) => {
			started.push(item);
			if (item === 0) throw failure;
			await gate.promise;
			completed.push(item);
			finished.resolve();

			return item;
		});

		await expect(mapping).rejects.toBe(failure);
		expect(completed).toEqual([]);

		gate.resolve();
		await finished.promise;
		// Flush the worker loop past the finished item: a new start would be
		// recorded synchronously by the mapper's first statement.
		await Bun.sleep(0);

		expect(completed).toEqual([1]);
		expect(started).toEqual([0, 1]);
	});

	it("rejects with the first error in time when a sibling rejects later", async () => {
		const firstFailure = new Error("first in time");
		const laterFailure = new Error("later");
		const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const started: number[] = [];

		const mapping = mapConcurrent([0, 1, 2, 3], 2, async (item) => {
			started.push(item);
			const gate = gates[item];
			if (gate) await gate.promise;
			if (item === 0) throw laterFailure;
			if (item === 1) throw firstFailure;

			return item;
		});

		gates[1]?.resolve();
		await expect(mapping).rejects.toBe(firstFailure);

		gates[0]?.resolve();
		await Bun.sleep(0);

		expect(started).toEqual([0, 1]);
	});
});

describe("waitForFile", () => {
	it("resolves immediately if file already exists", async () => {
		const tempPath = join(tmpdir(), `reelvault-test-waitforfile-exists-${crypto.randomUUID()}.txt`);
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
		const tempPath = join(tmpdir(), `reelvault-test-waitforfile-async-${crypto.randomUUID()}.txt`);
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
		const nonExistentPath = join(tmpdir(), `reelvault-test-nonexistent-${crypto.randomUUID()}.txt`);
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

		await expect(
			waitForFile(join(tmpdir(), `reelvault-test-aborted-${crypto.randomUUID()}.txt`), 1000, 20, controller.signal),
		).rejects.toBe(reason);
	});

	it("rejects with the abort reason when the signal aborts mid-wait", async () => {
		const controller = new AbortController();
		const reason = new Error("Cancelled mid-wait");
		const tempPath = join(tmpdir(), `reelvault-test-abort-midwait-${crypto.randomUUID()}.txt`);

		const waitPromise = waitForFile(tempPath, 10_000, 20, controller.signal);
		await Bun.sleep(20);
		controller.abort(reason);

		// Identity: a timeout or the file appearing would settle the wait with a different outcome.
		await expect(waitPromise).rejects.toBe(reason);
	});

	it("resolves normally when no signal is aborted", async () => {
		const tempPath = join(tmpdir(), `reelvault-test-abort-unaffected-${crypto.randomUUID()}.txt`);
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

describe("waitForFile shared polling", () => {
	const spies: Array<{ mockRestore(): void }> = [];
	const tempDirs: string[] = [];

	afterEach(async () => {
		for (const spy of spies.splice(0)) spy.mockRestore();
		for (const directory of tempDirs.splice(0)) await rm(directory, { recursive: true, force: true });
	});

	it("arms one interval for many waiters on one missing file in one directory", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-test-waitforfile-shared-"));
		tempDirs.push(directory);
		const intervalSpy = spyOn(globalThis, "setInterval");
		spies.push(intervalSpy);

		const controller = new AbortController();
		const reason = new Error("Cancelled shared wait");
		const filePath = join(directory, "segment-1.ts");
		const waits = Array.from({ length: 5 }, () => waitForFile(filePath, 10_000, 25, controller.signal));
		const armedDelays = intervalSpy.mock.calls.map((call) => call[1]);

		expect(armedDelays).toEqual([25]);

		controller.abort(reason);
		for (const wait of waits) await expect(wait).rejects.toBe(reason);
	});

	it("re-arms the shared interval at the shortest pollMs among the directory's waiters", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-test-waitforfile-shared-"));
		tempDirs.push(directory);
		const intervalSpy = spyOn(globalThis, "setInterval");
		spies.push(intervalSpy);

		const controller = new AbortController();
		const reason = new Error("Cancelled shared wait");
		const waits = [
			waitForFile(join(directory, "slow.ts"), 10_000, 100, controller.signal),
			waitForFile(join(directory, "fast.ts"), 10_000, 25, controller.signal),
			waitForFile(join(directory, "mid.ts"), 10_000, 50, controller.signal),
		];
		const armedDelays = intervalSpy.mock.calls.map((call) => call[1]);

		expect(armedDelays).toEqual([100, 25]);

		controller.abort(reason);
		for (const wait of waits) await expect(wait).rejects.toBe(reason);
	});

	it("rejects each waiter at its own deadline while a longer waiter on the same directory keeps waiting", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-test-waitforfile-shared-"));
		tempDirs.push(directory);

		const longPath = join(directory, "long.ts");
		const shortWait = waitForFile(join(directory, "short.ts"), 80, 20);
		const longWait = waitForFile(longPath, 5_000, 20);

		await expect(shortWait).rejects.toMatchObject({ category: "timeout", code: "file.wait_timeout" });
		await write(longPath, "created");
		await expect(longWait).resolves.toBeUndefined();
	});

	it("resolves every waiter of a file when the file appears", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-test-waitforfile-shared-"));
		tempDirs.push(directory);

		const filePath = join(directory, "segment-1.ts");
		const waits = [waitForFile(filePath, 2_000, 25), waitForFile(filePath, 2_000, 50), waitForFile(filePath, 2_000, 200)];

		await Bun.sleep(50);
		await write(filePath, "created");

		for (const wait of waits) await expect(wait).resolves.toBeUndefined();
	});
});

describe("waitForFile shared poller lifecycle", () => {
	const spies: Array<{ mockRestore(): void }> = [];
	const tempDirs: string[] = [];

	afterEach(async () => {
		for (const spy of spies.splice(0)) spy.mockRestore();
		for (const directory of tempDirs.splice(0)) await rm(directory, { recursive: true, force: true });
	});

	it("shares one probe cadence across fifty waiters on one missing file", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-test-waitforfile-shared-"));
		tempDirs.push(directory);
		const filePath = join(directory, "segment-1.ts");

		// The probe count is the invariant: one exists() per tick (plus the
		// initial probe), however many waiters share the directory poller.
		// BunFile instances share the Blob prototype, so spying there counts
		// the probes the poller makes internally. Over the 160 ms window a
		// 25 ms cadence fires at most seven ticks, so shared probing stays
		// far below one probe per waiter; per-waiter polling would exceed
		// the waiter count on the initial probes alone.
		const bunFilePrototype: BunFile = Object.getPrototypeOf(file(filePath));
		const existsSpy = spyOn(bunFilePrototype, "exists");
		spies.push(existsSpy);
		const intervalSpy = spyOn(globalThis, "setInterval");
		spies.push(intervalSpy);

		const controller = new AbortController();
		const reason = new Error("Cancelled shared wait");
		const waits = Array.from({ length: 50 }, () => waitForFile(filePath, 10_000, 25, controller.signal));
		const armedDelays = intervalSpy.mock.calls.map((call) => call[1]);

		await Bun.sleep(160);
		controller.abort(reason);
		for (const wait of waits) await expect(wait).rejects.toBe(reason);
		// Let any probe already in flight at abort time land before counting.
		await Bun.sleep(60);

		expect(armedDelays).toEqual([25]);
		expect(existsSpy.mock.calls.length).toBeLessThan(50);
	});

	it("does not tear down the shared poller when one waiter aborts", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-test-waitforfile-shared-"));
		tempDirs.push(directory);
		const filePath = join(directory, "segment-1.ts");

		// The poller surviving is the invariant: on filesystems where
		// fs.watch misses events the surviving waiters have only the poller.
		const clearSpy = spyOn(globalThis, "clearInterval");
		spies.push(clearSpy);

		const victim = new AbortController();
		const survivor = new AbortController();
		const reason = new Error("Cancelled one shared wait");
		const abortedWait = waitForFile(filePath, 2_000, 25, victim.signal);
		const waits = Array.from({ length: 3 }, () => waitForFile(filePath, 2_000, 25, survivor.signal));

		await Bun.sleep(50);
		victim.abort(reason);
		await expect(abortedWait).rejects.toBe(reason);
		expect(clearSpy.mock.calls).toEqual([]);

		await write(filePath, "created");
		for (const wait of waits) await expect(wait).resolves.toBeUndefined();
	});

	it("clears the shared interval when the last waiter settles", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-test-waitforfile-shared-"));
		tempDirs.push(directory);
		const filePath = join(directory, "segment-1.ts");

		const intervalSpy = spyOn(globalThis, "setInterval");
		spies.push(intervalSpy);
		const clearSpy = spyOn(globalThis, "clearInterval");
		spies.push(clearSpy);

		const waits = Array.from({ length: 3 }, () => waitForFile(filePath, 2_000, 25));
		const armedDelays = intervalSpy.mock.calls.map((call) => call[1]);

		await Bun.sleep(50);
		await write(filePath, "created");
		for (const wait of waits) await expect(wait).resolves.toBeUndefined();

		// Exactly one interval was armed and exactly one clear fired — by
		// the last waiter to settle, since the survivors resolved through
		// the same shared poller and watcher.
		expect(armedDelays).toEqual([25]);
		expect(clearSpy.mock.calls).toHaveLength(1);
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

	test("a default abort while queued settles as a cancellation, not the raw AbortError", async () => {
		const sem = createSemaphore(1);
		await sem.acquire();

		const controller = new AbortController();
		const queued = sem.acquire(controller.signal);
		controller.abort();

		await expect(queued).rejects.toThrow(CancellationError);
		sem.release();
	});

	test("a default abort before acquiring settles as a cancellation, not the raw AbortError", async () => {
		const sem = createSemaphore(1);
		const controller = new AbortController();
		controller.abort();

		await expect(sem.acquire(controller.signal)).rejects.toThrow(CancellationError);
		expect(sem.activeCount).toBe(0);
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
describe("createSemaphore priority lane", () => {
	test("grants a priority waiter ahead of queued bulk waiters, then the bulk queue", async () => {
		const sem = createSemaphore(1);
		await sem.acquire();

		const grants: string[] = [];
		const bulk = sem.acquire().then(() => {
			grants.push("bulk");
		});
		const priority = sem.acquirePriority().then(() => {
			grants.push("priority");
		});

		sem.release();
		await priority;
		expect(grants).toEqual(["priority"]);

		sem.release();
		await bulk;
		expect(grants).toEqual(["priority", "bulk"]);

		sem.release();
		expect(sem.activeCount).toBe(0);
	});

	test("grants the oldest bulk waiter after four priority bypasses", async () => {
		const sem = createSemaphore(1);
		await sem.acquire();

		const grants: string[] = [];
		const bulk = sem.acquire().then(() => {
			grants.push("bulk");
		});
		const [first, second, third, fourth, fifth, sixth] = [1, 2, 3, 4, 5, 6].map((n) =>
			sem.acquirePriority().then(() => {
				grants.push(`priority-${n}`);
			}),
		);

		// awaits: sequential — each release grants exactly one waiter and that grant must land before the next release
		sem.release();
		await first;
		sem.release();
		await second;
		sem.release();
		await third;
		sem.release();
		await fourth;
		sem.release();
		await bulk;
		sem.release();
		await fifth;
		sem.release();
		await sixth;

		expect(grants).toEqual(["priority-1", "priority-2", "priority-3", "priority-4", "bulk", "priority-5", "priority-6"]);

		sem.release();
		expect(sem.activeCount).toBe(0);
	});

	test("grants a queued waiter before a newcomer when the limit rises", async () => {
		let limit = 1;
		const sem = createSemaphore(() => limit);
		await sem.acquire();

		const grants: string[] = [];
		const queued = sem.acquire().then(() => {
			grants.push("queued");
		});

		limit = 2;
		const newcomer = sem.acquire().then(() => {
			grants.push("newcomer");
		});

		await queued;
		expect(grants).toEqual(["queued"]);
		expect(sem.activeCount).toBe(2);

		sem.release();
		await newcomer;
		expect(grants).toEqual(["queued", "newcomer"]);

		sem.release();
		sem.release();
		expect(sem.activeCount).toBe(0);
	});
});

/** A value that is thenable without being a Promise instance: an intentional fixture for the foreign-thenable path. */
function foreignThenable<T>(settle: (onFulfilled: (value: T) => void, onRejected: (reason: unknown) => void) => void): PromiseLike<T> {
	const thenable: unknown = new Proxy(
		{},
		{
			get: (_target, property) => (property === "then" ? settle : undefined),
		},
	);

	return thenable as PromiseLike<T>;
}

describe("withTimeoutIfThenable", () => {
	test("returns a synchronous value itself instead of racing it against a timer", () => {
		const result = { title: "sync-result" };

		expect(withTimeoutIfThenable(result, 1000, "sync dispatch")).toBe(result);
	});

	test("returns an object with a non-function then property itself", () => {
		const result: unknown = new Proxy(
			{ title: "sync-result" },
			{
				get: (target, property) => (property === "then" ? "not a thenable" : Reflect.get(target, property)),
			},
		);

		expect(withTimeoutIfThenable(result, 1000, "sync dispatch")).toBe(result);
	});

	test("resolves a promise that fulfills before the deadline", async () => {
		await expect(withTimeoutIfThenable(Promise.resolve("async-value"), 1000, "async dispatch")).resolves.toBe("async-value");
	});

	test("rejects with the reason a promise rejects with", async () => {
		const failure = new Error("async failure");

		await expect(withTimeoutIfThenable(Promise.reject(failure), 1000, "async dispatch")).rejects.toBe(failure);
	});

	test("resolves a foreign thenable that fulfills before the deadline", async () => {
		const foreign = foreignThenable<string>((onFulfilled) => onFulfilled("thenable-value"));

		await expect(withTimeoutIfThenable(foreign, 1000, "thenable dispatch")).resolves.toBe("thenable-value");
	});

	test("rejects with the reason a foreign thenable rejects with", async () => {
		const failure = new Error("thenable failure");
		const foreign = foreignThenable<string>((_onFulfilled, onRejected) => onRejected(failure));

		await expect(withTimeoutIfThenable(foreign, 1000, "thenable dispatch")).rejects.toBe(failure);
	});

	test("times out a foreign thenable that never settles, naming the dispatch", async () => {
		const never = foreignThenable<string>(() => undefined);

		const raced: Promise<unknown> = Promise.resolve(withTimeoutIfThenable(never, 5, "never dispatch"));
		const failure: unknown = await raced.catch((error: unknown) => error);

		if (!(failure instanceof PromiseTimeoutError)) throw new Error("Expected a PromiseTimeoutError");
		expect(failure.message).toBe("never dispatch exceeded 5ms timeout");
	});
});
