import { describe, expect, test } from "bun:test";

import { RecurringTimer } from "./recurring-timer.utils";

describe("RecurringTimer", () => {
	test("ticks after start() and stops ticking after stop()", async () => {
		const firstTick = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let calls = 0;
		const timer = new RecurringTimer(() => {
			calls++;
			if (calls === 1) firstTick.resolve();

			return release.promise;
		}, 5);

		expect(timer.running).toBeFalse();
		timer.start();
		timer.start();
		expect(timer.running).toBeTrue();

		// Hold the first tick open: a second chain from the ignored start would
		// enter the callback again while this one is still gated.
		await firstTick.promise;
		timer.stop();
		release.resolve();
		await Bun.sleep(30);

		expect(calls).toBe(1);
		expect(timer.running).toBeFalse();
	});

	test("routes an async callback failure to onError and keeps ticking", async () => {
		const failure = new Error("async failure");
		const errors: unknown[] = [];
		let calls = 0;
		const routed = Promise.withResolvers<void>();
		const timer = new RecurringTimer(
			() => {
				calls++;
				// The timer only stops on its second tick: reaching it proves the
				// first failure did not stop the interval.
				if (calls === 2) timer.stop();

				return Promise.reject(failure);
			},
			5,
			(error) => {
				errors.push(error);
				if (errors.length === 2) routed.resolve();
			},
		);

		timer.start();
		await routed.promise;

		expect(calls).toBe(2);
		expect(errors).toHaveLength(2);
		expect(errors[0]).toBe(failure);
		expect(errors[1]).toBe(failure);
	});

	test("routes a synchronous callback failure to onError", async () => {
		const failure = new Error("sync failure");
		const errors: unknown[] = [];
		let calls = 0;
		const timer = new RecurringTimer(
			() => {
				calls++;
				timer.stop();

				throw failure;
			},
			5,
			(error) => {
				errors.push(error);
			},
		);

		timer.start();
		await Bun.sleep(20);

		expect(calls).toBe(1);
		expect(errors).toHaveLength(1);
		expect(errors[0]).toBe(failure);
	});

	test("a stop/start cycle during a tick leaves a single chain of ticks", async () => {
		const firstEntered = Promise.withResolvers<void>();
		const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		let tick = 0;
		let inFlight = 0;
		let maxInFlight = 0;
		const timer = new RecurringTimer(async () => {
			const gate = gates[Math.min(tick++, 1)]!;
			inFlight++;
			if (inFlight > maxInFlight) maxInFlight = inFlight;
			if (tick === 1) firstEntered.resolve();
			await gate.promise;
			inFlight--;
		}, 5);

		timer.start();
		await firstEntered.promise;
		timer.stop();
		timer.start();
		gates[0]!.resolve();
		await Bun.sleep(40);
		timer.stop();

		expect(maxInFlight).toBe(1);
		gates[1]!.resolve();
	});
});
