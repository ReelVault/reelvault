import { describe, expect, test } from "bun:test";

import { perRequestResources, startEventLoopLagSampler } from "./rss.utils";

describe("perRequestResources", () => {
	test("splits RSS growth and CPU time over the successful requests", () => {
		const sample = { rss: { startBytes: 1000, endBytes: 1400 }, cpu: { startMs: 10, endMs: 60, deltaMs: 50 } };

		expect(perRequestResources(sample, 100)).toEqual({
			rssDeltaBytesPerRequest: 4,
			cpuMsPerRequest: 0.5,
			cpuMicrosPerRequest: 500,
		});
	});

	test("a window without successes has no per-request cost", () => {
		expect(perRequestResources({ rss: {}, cpu: {} }, 0)).toEqual({});
	});

	test("missing counters stay absent instead of becoming zero", () => {
		expect(perRequestResources({ rss: { startBytes: 10, endBytes: 30 }, cpu: {} }, 10)).toEqual({ rssDeltaBytesPerRequest: 2 });
	});
});

describe("startEventLoopLagSampler", () => {
	test("reports a summary with ordered percentiles after a blocked stretch", async () => {
		const stop = startEventLoopLagSampler(10);
		const until = performance.now() + 60;
		while (performance.now() < until) {
			// Block the event loop on purpose: the sampler must see the lateness.
		}
		await Bun.sleep(40);
		const summary = stop();
		expect(summary.samples).toBeGreaterThan(0);
		expect(summary.maxMs).toBeGreaterThanOrEqual(summary.p95Ms);
		expect(summary.p95Ms).toBeGreaterThanOrEqual(summary.meanMs);
	});
});
