import { describe, expect, test } from "bun:test";

import { KeyedMutex } from "./concurrency.utils";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
	let capturedResolve!: (value: T) => void;
	let capturedReject!: (error: unknown) => void;
	const promise = new Promise<T>((resolve, reject) => {
		capturedResolve = resolve;
		capturedReject = reject;
	});

	return { promise, resolve: capturedResolve, reject: capturedReject };
}

describe("keyed mutex", () => {
	test("serialises overlapping sections of one key in submission order", async () => {
		const mutex = new KeyedMutex();
		const order: string[] = [];
		const task = (name: string, delayMs: number) =>
			mutex.runExclusive("global", async () => {
				order.push(`${name}:start`);
				await Bun.sleep(delayMs);
				order.push(`${name}:end`);
			});

		await Promise.all([task("a", 20), task("b", 1)]);
		expect(order).toEqual(["a:start", "a:end", "b:start", "b:end"]);
	});

	test("a failing section does not block the next one", async () => {
		const mutex = new KeyedMutex();
		const boom = new Error("boom");
		await expect(mutex.runExclusive("global", () => Promise.reject(boom))).rejects.toBe(boom);
		await expect(mutex.runExclusive("global", async () => "ok")).resolves.toBe("ok");
	});

	test("serialises only the same key and lets other keys run concurrently", async () => {
		const mutex = new KeyedMutex();
		const order: string[] = [];
		const task = (key: string, name: string, delayMs: number) =>
			mutex.runExclusive(key, async () => {
				order.push(`${name}:start`);
				await Bun.sleep(delayMs);
				order.push(`${name}:end`);
			});

		await Promise.all([task("x", "x1", 20), task("x", "x2", 1), task("y", "y1", 1)]);

		// Same key is strict FIFO.
		expect(order.indexOf("x1:end")).toBeLessThan(order.indexOf("x2:start"));
		// A different key starts before the same-key queue drains.
		expect(order.indexOf("y1:start")).toBeLessThan(order.indexOf("x2:start"));
	});

	test("a queued run still receives its own rejection without poisoning the lock", async () => {
		const mutex = new KeyedMutex();
		const gate = deferred<void>();
		const first = mutex.runExclusive("library-1", () => gate.promise);
		const secondError = new Error("second failed");
		const second = mutex.runExclusive("library-1", () => Promise.reject(secondError));
		const secondOutcome = second.then(
			() => undefined,
			(error: unknown) => error,
		);

		gate.resolve(undefined);
		await expect(first).resolves.toBeUndefined();
		expect(await secondOutcome).toBe(secondError);

		await expect(mutex.runExclusive("library-1", async () => "third")).resolves.toBe("third");
	});

	test("a finished run does not release the tail the next run installed", async () => {
		const mutex = new KeyedMutex();
		const firstGate = deferred<void>();
		const secondGate = deferred<void>();
		const order: string[] = [];

		const first = mutex.runExclusive("library-1", async () => {
			order.push("first:start");
			await firstGate.promise;
			order.push("first:end");
		});
		// The second run installs its own tail while the first still holds the lock.
		const second = mutex.runExclusive("library-1", async () => {
			order.push("second:start");
			await secondGate.promise;
		});
		await Bun.sleep(10);

		firstGate.resolve(undefined);
		await first;

		// A third run arrives after the first finished but while the second still holds the lock.
		const third = mutex.runExclusive("library-1", async () => {
			await Promise.resolve();
			order.push("third:start");
		});
		await Bun.sleep(10);

		// The third run waits for the second one; releasing the tail would let it run first.
		expect(order).toEqual(["first:start", "first:end", "second:start"]);

		secondGate.resolve(undefined);
		await Promise.all([second, third]);
		expect(order).toEqual(["first:start", "first:end", "second:start", "third:start"]);
	});
});

describe("keyed mutex uncontended sections", () => {
	test("starts an uncontended section before runExclusive returns", async () => {
		const mutex = new KeyedMutex();
		const order: string[] = [];

		const run = mutex.runExclusive("global", () => {
			order.push("fn:start");
			return Promise.resolve(42);
		});
		order.push("after-call");

		await expect(run).resolves.toBe(42);
		expect(order).toEqual(["fn:start", "after-call"]);
	});

	test("returns each sequential section its own value in order", async () => {
		const mutex = new KeyedMutex();
		const order: string[] = [];

		const first = await mutex.runExclusive("global", () => {
			order.push("a");
			return Promise.resolve("A");
		});
		const second = await mutex.runExclusive("global", () => {
			order.push("b");
			return Promise.resolve("B");
		});

		expect(first).toBe("A");
		expect(second).toBe("B");
		expect(order).toEqual(["a", "b"]);
	});

	test("releases a throwing gated section so the queued section runs", async () => {
		const mutex = new KeyedMutex();
		const order: string[] = [];
		const gate = deferred<void>();
		const boom = new Error("boom");
		const first = mutex.runExclusive("library-1", async () => {
			order.push("first:start");
			await gate.promise;
			throw boom;
		});
		const firstOutcome = first.then(
			() => "resolved",
			(error: unknown) => error,
		);
		const second = mutex.runExclusive("library-1", () => {
			order.push("second:start");
			return Promise.resolve("second-ok");
		});
		await Bun.sleep(10);

		expect(order).toEqual(["first:start"]);
		gate.resolve(undefined);

		expect(await firstOutcome).toBe(boom);
		await expect(second).resolves.toBe("second-ok");
		await expect(
			mutex.runExclusive("library-1", () => {
				order.push("third:start");
				return Promise.resolve("third-ok");
			}),
		).resolves.toBe("third-ok");
		expect(order).toEqual(["first:start", "second:start", "third:start"]);
	});
});

describe("keyed mutex nested sections", () => {
	test("runs a nested section for a different key inside the outer section", async () => {
		const mutex = new KeyedMutex();
		const order: string[] = [];

		const value = await mutex.runExclusive("outer", async () => {
			order.push("outer:start");
			const inner = await mutex.runExclusive("inner", () => {
				order.push("inner:start");
				order.push("inner:end");
				return Promise.resolve("inner-val");
			});
			order.push("outer:end");
			return inner;
		});

		expect(value).toBe("inner-val");
		expect(order).toEqual(["outer:start", "inner:start", "inner:end", "outer:end"]);
	});

	// Non-reentrant by design: reacquiring the held key waits for itself. The
	// timeout only proves the nested section never runs; it cannot complete.
	test("never runs a nested section that reacquires the same key", async () => {
		const mutex = new KeyedMutex();
		const order: string[] = [];

		const attempt = mutex.runExclusive("global", async () => {
			order.push("outer:start");
			const inner = await mutex.runExclusive("global", () => {
				order.push("inner:start");
				return Promise.resolve("inner");
			});
			order.push("outer:end");
			return inner;
		});
		const verdict = await Promise.race([
			attempt.then(
				() => "completed",
				() => "rejected",
			),
			Bun.sleep(100).then(() => "timeout"),
		]);

		expect(verdict).toBe("timeout");
		expect(order).toEqual(["outer:start"]);
	});
});

describe("keyed mutex queued sections", () => {
	test("runs many queued sections in arrival order after the holder finishes", async () => {
		const mutex = new KeyedMutex();
		const order: string[] = [];
		const gate = deferred<void>();
		const first = mutex.runExclusive("global", async () => {
			order.push("w0:start");
			await gate.promise;
			order.push("w0:end");
		});
		const waiters = [1, 2, 3, 4].map((n) =>
			mutex.runExclusive("global", () => {
				order.push(`w${n}:start`);
				order.push(`w${n}:end`);
				return Promise.resolve(n);
			}),
		);
		await Bun.sleep(10);

		expect(order).toEqual(["w0:start"]);
		gate.resolve(undefined);

		await expect(Promise.all(waiters)).resolves.toEqual([1, 2, 3, 4]);
		await first;
		expect(order).toEqual(["w0:start", "w0:end", "w1:start", "w1:end", "w2:start", "w2:end", "w3:start", "w3:end", "w4:start", "w4:end"]);
	});

	test("runs the next section after forget while a queued section still waits for the holder", async () => {
		const mutex = new KeyedMutex();
		const order: string[] = [];
		const gate = deferred<void>();
		const first = mutex.runExclusive("library-1", async () => {
			order.push("first:start");
			await gate.promise;
			order.push("first:end");
		});
		const queued = mutex.runExclusive("library-1", () => {
			order.push("queued:start");
			order.push("queued:end");
			return Promise.resolve("queued");
		});
		await Bun.sleep(10);

		mutex.forget("library-1");
		const jumper = mutex.runExclusive("library-1", () => {
			order.push("jumper:start");
			order.push("jumper:end");
			return Promise.resolve("jumper");
		});
		await Bun.sleep(10);

		expect(order).toEqual(["first:start", "jumper:start", "jumper:end"]);
		gate.resolve(undefined);

		await expect(Promise.all([queued, jumper])).resolves.toEqual(["queued", "jumper"]);
		await first;
		expect(order).toEqual(["first:start", "jumper:start", "jumper:end", "first:end", "queued:start", "queued:end"]);
	});
});
