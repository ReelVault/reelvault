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
});
