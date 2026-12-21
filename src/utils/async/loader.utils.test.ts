import { describe, expect, test } from "bun:test";

import { createRetryableLoader } from "./loader.utils";

describe("createRetryableLoader", () => {
	test("starts one load and shares its result with every caller", async () => {
		let loads = 0;
		const loader = createRetryableLoader(() => {
			loads++;

			return Promise.resolve("tools");
		});

		const [first, second] = await Promise.all([loader(), loader()]);

		expect(first).toBe("tools");
		expect(second).toBe("tools");
		expect(loads).toBe(1);
		expect(await loader()).toBe("tools");
		expect(loads).toBe(1);
	});

	test("retries after a rejection instead of replaying it", async () => {
		let loads = 0;
		const loader = createRetryableLoader(() => {
			loads++;
			if (loads === 1) return Promise.reject(new Error("transient"));

			return Promise.resolve("tools");
		});

		await expect(loader()).rejects.toThrow("transient");
		expect(await loader()).toBe("tools");
		expect(loads).toBe(2);
	});
});
