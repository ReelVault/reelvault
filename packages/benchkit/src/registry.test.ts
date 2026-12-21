import { describe, expect, test } from "bun:test";

import { bench, cleanupFixtures, collectUnits, compare, fixture, group, markCollection, task } from "./bench.registry";
import { compareVariants } from "./compare.utils";
import { Recorder } from "./task.recorder";

describe("compareVariants", () => {
	test("declares a winner when equal passes", () => {
		const outcome = compareVariants(
			"fast vs slow",
			[
				{ name: "slow", fn: () => Array.from({ length: 500 }, (_, i) => i).reduce((a, b) => a + b, 0) },
				{ name: "fast", fn: () => 500 * 499 * 0.5 },
			],
			{ iterations: 30, equal: (a, b) => a === b },
		);
		expect(outcome.equalOk).toBe(true);
		expect(outcome.winner).toBe("fast");
		expect(outcome.variants.map((variant) => variant.name)).toEqual(["slow", "fast"]);
	});

	test("suppresses the winner when equal rejects", () => {
		const outcome = compareVariants(
			"broken pair",
			[
				{ name: "a", fn: () => 1 },
				{ name: "b", fn: () => 2 },
			],
			{ iterations: 5, equal: (a, b) => a === b },
		);
		expect(outcome.equalOk).toBe(false);
		expect(outcome.winner).toBe("");
	});

	test("declares the fastest variant without equal, whatever the outputs", () => {
		const outcome = compareVariants(
			"no check",
			[
				{ name: "slow", fn: () => Array.from({ length: 500 }, (_, i) => i).reduce((a, b) => a + b, 0) },
				{ name: "fast", fn: () => 1 },
			],
			{ iterations: 30 },
		);
		expect(outcome.equalOk).toBe(true);
		expect(outcome.winner).toBe("fast");
	});
});

describe("registry", () => {
	test("registers units in order with the active group label", () => {
		const mark = markCollection();
		bench("standalone", () => 1);
		group("grp", () => {
			bench("inside", () => 2);
		});
		compare("cmp", { variants: { a: () => 1 } });
		task("tsk", () => ({ ok: true }));
		const units = collectUnits(mark);
		expect(units.map((unit) => unit.kind)).toEqual(["bench", "bench", "compare", "task"]);
		expect(units[0]).toMatchObject({ kind: "bench", group: "" });

		expect(units[1]).toMatchObject({ kind: "bench", group: "grp" });
	});

	test("collectUnits drains from the mark", () => {
		const mark = markCollection();
		bench("drained", () => 1);
		expect(collectUnits(mark)).toHaveLength(1);
		expect(collectUnits(mark)).toHaveLength(0);
	});
});

describe("fixture", () => {
	test("resolves once, cleans up in reverse order", async () => {
		const order: string[] = [];
		const slow = fixture("slow", async ({ onCleanup }) => {
			await new Promise((resolve) => {
				setTimeout(resolve, 5);
			});
			onCleanup(() => {
				order.push("slow");
			});

			return "slow-value";
		});
		const fast = fixture("fast", ({ onCleanup }) => {
			onCleanup(() => {
				order.push("fast");
			});

			return "fast-value";
		});

		const mark = markCollection();
		collectUnits(mark);
		expect(await Promise.all([fast(), slow(), fast()])).toEqual(["fast-value", "slow-value", "fast-value"]);
		await cleanupFixtures();
		expect(order).toEqual(["slow", "fast"]);
	});

	test("reports a failed fixture setup and still tears down the fixtures that resolved before it", async () => {
		const cleanups: string[] = [];
		const good = fixture("good", ({ onCleanup }) => {
			onCleanup(() => {
				cleanups.push("good");
			});

			return 1;
		});
		const boom = new Error("setup boom");
		const bad = fixture("bad", () => {
			throw boom;
		});

		const mark = markCollection();
		collectUnits(mark);
		await good();
		await expect(bad()).rejects.toMatchObject({ cause: boom });
		await cleanupFixtures();
		expect(cleanups).toEqual(["good"]);
	});
});

describe("Recorder", () => {
	test("records latencies and errors", () => {
		const recorder = new Recorder();
		recorder.record("op", 10, true);
		recorder.record("op", 20, false);
		recorder.recordError("dead");
		expect(recorder.summary()).toEqual([
			{ label: "op", count: 2, errors: 1, p50: 10, p95: 20, p99: 20, max: 20 },
			{ label: "dead", count: 0, errors: 1, p50: 0, p95: 0, p99: 0, max: 0 },
		]);
		const serialized = recorder.serialize();
		expect(serialized.op?.errors).toBe(1);
		expect(serialized.op?.meanMs).toBe(15);
	});

	test("times an operation as one sample, and a throw as a failed one", async () => {
		const recorder = new Recorder();
		await recorder.time("op", () => Promise.resolve(true));
		await recorder.time("op", () => Promise.resolve(false));
		await recorder.time("op", () => Promise.reject(new Error("down")));

		expect(recorder.summary()).toMatchObject([{ label: "op", count: 3, errors: 2 }]);
	});
});
