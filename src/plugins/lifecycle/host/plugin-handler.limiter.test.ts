import { afterEach, describe, expect, test } from "bun:test";

import { systemResourcesService } from "@/config/system-resources.service";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { pluginHandlerLimiter } from "./plugin-handler.limiter";

const activeStubs: Array<{ restore(): void }> = [];

afterEach(() => {
	for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
});

function useBudget(get: () => number): void {
	activeStubs.push(stubMethod(systemResourcesService, "getIoConcurrency", get));
}

describe("plugin handler limiter", () => {
	test("reserves a free slot synchronously and queues once the budget is full", () => {
		useBudget(() => 1);

		expect(pluginHandlerLimiter.acquire()).toBeUndefined();
		expect(pluginHandlerLimiter.acquire()).toBeInstanceOf(Promise);
		pluginHandlerLimiter.release();
		pluginHandlerLimiter.release();
	});

	test("serves queued acquirers in acquire order", async () => {
		useBudget(() => 1);
		expect(pluginHandlerLimiter.acquire()).toBeUndefined();
		const firstQueued = pluginHandlerLimiter.acquire();
		const secondQueued = pluginHandlerLimiter.acquire();
		const order: string[] = [];
		const first = (async () => {
			await firstQueued;
			order.push("first");
		})();
		const second = (async () => {
			await secondQueued;
			order.push("second");
		})();

		pluginHandlerLimiter.release();
		await first;
		expect(order).toEqual(["first"]);
		pluginHandlerLimiter.release();
		await second;
		expect(order).toEqual(["first", "second"]);
		pluginHandlerLimiter.release();
	});

	test("grants a long queue in acquire order and keeps the fast path after it drains", async () => {
		useBudget(() => 1);
		expect(pluginHandlerLimiter.acquire()).toBeUndefined();

		const granted: number[] = [];
		const queued = Array.from({ length: 64 }, (_, index) => {
			const waiting = pluginHandlerLimiter.acquire();
			if (!waiting) throw new Error(`acquire ${index} was not queued`);

			return waiting.then(() => {
				granted.push(index);
			});
		});

		for (let released = 0; released < queued.length; released++) pluginHandlerLimiter.release();
		await Promise.all(queued);
		// The last granted waiter still holds its slot.
		pluginHandlerLimiter.release();

		expect(granted).toEqual(Array.from({ length: 64 }, (_, index) => index));

		// The drained queue leaves no stale head: a free slot is immediate again.
		expect(pluginHandlerLimiter.acquire()).toBeUndefined();
		pluginHandlerLimiter.release();
	});

	test("hands a raised maximum to a queued acquirer on the next acquire", async () => {
		let limit = 1;
		useBudget(() => limit);
		expect(pluginHandlerLimiter.acquire()).toBeUndefined();
		let granted = false;
		const waiting = (async () => {
			await pluginHandlerLimiter.acquire();
			granted = true;
			pluginHandlerLimiter.release();
		})();

		limit = 2;
		const third = pluginHandlerLimiter.acquire();
		await waiting;
		expect(granted).toBeTrue();
		await third;
		pluginHandlerLimiter.release();
		pluginHandlerLimiter.release();
	});
});
