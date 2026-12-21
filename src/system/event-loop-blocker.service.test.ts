import jsc from "bun:jsc";
import { describe, expect, test } from "bun:test";

import { EventLoopBlockerService, type ProfilerTrace, summarizeBlock } from "./event-loop-blocker.service";

function trace(name: string, line = 10): ProfilerTrace {
	return { frames: [{ name, sourceURL: "/srv/src/services/backup.ts", line }] };
}

function clockOf(readings: number[]): () => number {
	let index = 0;

	return () => readings[Math.min(index++, readings.length - 1)] ?? 0;
}

describe("summarizeBlock", () => {
	test("ranks stacks by how many samples ended in them", () => {
		const culprits = summarizeBlock([trace("hashFile"), trace("hashFile"), trace("hashFile"), trace("parseJson")]);

		expect(culprits).toEqual([
			{ share: 0.75, stack: "hashFile (services/backup.ts:10)" },
			{ share: 0.25, stack: "parseJson (services/backup.ts:10)" },
		]);
	});

	test("reports nothing for a block without samples", () => {
		expect(summarizeBlock([])).toEqual([]);
		expect(summarizeBlock([{ frames: [] }])).toEqual([]);
	});

	test("names a frame that has no source or no name", () => {
		const [culprit] = summarizeBlock([{ frames: [{}, { name: "hashFile" }] }]);

		expect(culprit?.stack).toBe("<anonymous> (native) < hashFile (native)");
	});

	test("drops the line of a frame that has none", () => {
		const [culprit] = summarizeBlock([trace("native", 4_294_967_295)]);

		expect(culprit?.stack).toBe("native (services/backup.ts)");
	});
});

interface Warning {
	message: string;
	fields: unknown;
}

function recordingLogger(): { warnings: Warning[]; warn: (message: string, fields?: unknown) => void } {
	const warnings: Warning[] = [];

	return {
		warnings,
		warn: (message, fields) => {
			warnings.push({ message, fields });
		},
	};
}

describe("EventLoopBlockerService", () => {
	test("stays quiet while the loop is healthy, and drains the samples on every probe", () => {
		const logger = recordingLogger();
		let drained = 0;
		const service = new EventLoopBlockerService(
			clockOf([0, 100, 200, 300]),
			() => {
				drained++;

				return [trace("idle")];
			},
			() => undefined,
			logger,
		);
		service.init();
		service.check();
		service.check();

		expect({ warnings: logger.warnings.length, drained }).toEqual({ warnings: 0, drained: 2 });
	});

	test("a probe that fires 500 ms late logs the stacks that ran during the block", () => {
		const logger = recordingLogger();
		const service = new EventLoopBlockerService(
			clockOf([0, 30_100]),
			() => [trace("hashFile"), trace("hashFile")],
			() => undefined,
			logger,
		);
		service.init();
		service.check();
		service.shutdown();

		expect(logger.warnings).toEqual([
			{
				message: "Event loop was blocked",
				fields: { blockedMs: 30_000, samples: 2, culprits: [{ share: 1, stack: "hashFile (services/backup.ts:10)" }] },
			},
		]);
	});

	test("reports a block without a culprit when the profiler cannot start", () => {
		const logger = recordingLogger();
		const service = new EventLoopBlockerService(
			clockOf([0, 30_100]),
			() => [trace("never drained")],
			() => {
				throw new Error("unsupported");
			},
			logger,
		);
		service.init();
		service.check();
		service.shutdown();

		expect(logger.warnings.map((warning) => warning.message)).toEqual([
			"Sampling profiler unavailable — blocks are reported without a culprit",
			"Event loop was blocked",
		]);
	});

	test("starts the real sampling profiler at a 10 ms sample interval", () => {
		const service = new EventLoopBlockerService(undefined, undefined, undefined, recordingLogger());
		service.init();
		const drainTraces: unknown = Reflect.get(jsc, "samplingProfilerStackTraces");
		const drained: unknown = typeof drainTraces === "function" ? Reflect.apply(drainTraces, jsc, []) : undefined;
		service.shutdown();

		const interval: unknown = typeof drained === "object" && drained !== null ? Reflect.get(drained, "interval") : undefined;
		expect(interval).toBe(0.01);
	});

	test("the real sampling profiler names the function that held the thread", () => {
		const logger = recordingLogger();
		const service = new EventLoopBlockerService(undefined, undefined, undefined, logger);
		service.init();
		service.check();
		const startedAt = Date.now();
		let sink = 0;
		while (Date.now() - startedAt < 700) sink += Math.sqrt(sink + 1);
		service.check();
		service.shutdown();

		const [warning] = logger.warnings;
		expect({
			message: warning?.message,
			culpritFound: JSON.stringify(warning?.fields).includes("event-loop-blocker.service.test.ts"),
		}).toEqual({
			message: "Event loop was blocked",
			culpritFound: true,
		});
	});
});
