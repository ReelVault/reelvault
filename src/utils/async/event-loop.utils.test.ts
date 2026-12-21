import { describe, expect, test } from "bun:test";

import { createLoopYielder } from "./event-loop.utils";

describe("createLoopYielder", () => {
	test("lets a queued timer run when the slice is spent", async () => {
		const order: string[] = [];
		setTimeout(() => order.push("timer"), 0);

		await createLoopYielder(0)();
		order.push("after yield");

		expect(order).toEqual(["timer", "after yield"]);
	});

	test("keeps running without a hand-back while the slice has room", async () => {
		const order: string[] = [];
		setTimeout(() => order.push("timer"), 0);

		await createLoopYielder(60_000)();
		order.push("after call");

		expect(order).toEqual(["after call"]);
	});

	test("checks the clock only every Nth call, so the hand-back lands on the Nth item", async () => {
		const order: string[] = [];
		setTimeout(() => order.push("timer"), 0);
		const yieldLoop = createLoopYielder(0, { checkEvery: 3 });

		await yieldLoop();
		await yieldLoop();
		order.push("after 2 calls");
		await yieldLoop();
		order.push("after 3 calls");

		expect(order).toEqual(["after 2 calls", "timer", "after 3 calls"]);
	});

	test("returns nothing while the slice has room, so per-item callers never await", () => {
		const yieldLoop = createLoopYielder(60_000, { checkEvery: 2, primitive: "turn" });

		expect(yieldLoop()).toBeUndefined();
		expect(yieldLoop()).toBeUndefined();
	});

	test("waits when the slice is spent, so a queued timer runs before the wait resolves", async () => {
		const order: string[] = [];
		setTimeout(() => order.push("timer"), 0);
		const handedBack = createLoopYielder(0)();
		order.push("called");
		await handedBack;
		order.push("after wait");

		expect(order).toEqual(["called", "timer", "after wait"]);
	});

	test("never hands back while the slice has room, even across many counted calls", async () => {
		const order: string[] = [];
		setTimeout(() => order.push("timer"), 0);
		const yieldLoop = createLoopYielder(60_000, { checkEvery: 2, primitive: "turn" });

		for (let call = 0; call < 5; call++) await yieldLoop();
		order.push("after calls");

		expect(order).toEqual(["after calls"]);
	});

	test("turn primitive resolves before a queued 1ms timer, unlike the timer wait", async () => {
		const order: string[] = [];
		setTimeout(() => order.push("timer"), 0);

		await createLoopYielder(0, { primitive: "turn" })();
		order.push("after yield");
		await Bun.sleep(5);

		expect(order).toEqual(["after yield", "timer"]);
	});

	test("turn primitive hands back through a queued zero wait when the slice is spent", async () => {
		const order: string[] = [];
		const marker = Bun.sleep(0).then(() => {
			order.push("marker");
		});

		await createLoopYielder(0, { primitive: "turn" })();
		order.push("after yield");
		await marker;

		expect(order).toEqual(["marker", "after yield"]);
	});
});
