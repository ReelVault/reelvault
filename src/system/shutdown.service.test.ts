import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { logger } from "@/utils/logging/logger.utils";

import { type MethodStub, stubMethod } from "../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../tests/helpers/module-mock.helper";
import { Shutdown, shutdownDeadlineMs, type ShutdownStep } from "./shutdown.service";

const activeStubs: MethodStub[] = [];
const activeCleanups: Array<() => Promise<void>> = [];

/** The sink behavior the current case installs behind the mocked flushLogs. */
let flushBehavior: () => Promise<void> = async () => undefined;
mockModuleWithRealExports("@/utils/logging/logger.utils", {
	flushLogs: async () => {
		await flushBehavior();
	},
});

afterAll(() => {
	restoreModuleMocks();
});

afterEach(async () => {
	for (const cleanup of activeCleanups.splice(0).toReversed()) await cleanup();
	for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
});

/** Polls a synchronization condition; a case asserts the outcome only after it settles or the cap passes. */
async function waitUntil(condition: () => boolean): Promise<boolean> {
	const deadline = Date.now() + 2_000;
	while (!condition() && Date.now() < deadline) {
		await new Promise((resolve) => {
			setTimeout(resolve, 5);
		});
	}
	return condition();
}

/** The shutdown path ends in `process.exit`; keep the test process alive and observe the code. */
function stubExit() {
	const stub = stubMethod(process, "exit", () => undefined);
	activeStubs.push(stub);

	return stub;
}

/**
 * init() registers its signal callbacks on process and exposes no entry point for
 * them, so capture the callbacks instead of registering them and drive the case
 * through the captured SIGTERM/SIGINT callbacks. The graceful step stays gated
 * until afterEach releases it behind a fast flush, so the global deadline timer
 * always clears before the exit stub is restored.
 */
function startCapturedSignalShutdown(events: string[], flush: () => Promise<void>, expectedExitCode = 0) {
	flushBehavior = flush;
	let stepEntered = false;
	let releaseStep: () => void = () => undefined;
	const stepGate = new Promise<void>((resolve) => {
		releaseStep = resolve;
	});
	const steps: ShutdownStep[] = [
		{
			name: "slow",
			message: "slow step",
			timeoutMs: 60_000,
			run: async () => {
				stepEntered = true;
				await stepGate;
			},
		},
	];
	const shutdown = new Shutdown(steps, { logFlushBudgetMs: 40, marginMs: 40 });
	const exit = stubMethod(process, "exit", (code?: number) => {
		events.push(`exit:${code ?? 0}`);
	});
	activeStubs.push(exit);
	const handlers = new Map<string, (...args: unknown[]) => void>();
	activeStubs.push(
		stubMethod(process, "on", (event: string, handler: (...args: unknown[]) => void) => {
			handlers.set(event, handler);

			return process;
		}),
	);
	shutdown.init();
	activeCleanups.push(async () => {
		flushBehavior = async () => undefined;
		releaseStep();
		await waitUntil(
			() => events.includes(`exit:${expectedExitCode}`) || !(shutdown.inProgress || events.some((event) => event.startsWith("exit:"))),
		);
	});

	return {
		exit,
		signal: (name: "SIGTERM" | "SIGINT") => handlers.get(name)?.(),
		uncaughtException: (error: Error) => handlers.get("uncaughtException")?.(error),
		unhandledRejection: (reason: unknown, promise: Promise<unknown>) => handlers.get("unhandledRejection")?.(reason, promise),
		release: () => releaseStep(),
		stepEntered: () => stepEntered,
	};
}

/** A stop step that records its start, waits on the shared gate, then records its end. */
function gatedStop(events: string[], gate: Promise<void>, name: string): () => Promise<void> {
	return async () => {
		events.push(`start:${name}`);
		await gate;
		events.push(`end:${name}`);
	};
}

function instantStop(events: string[], name: string): () => void {
	return () => {
		events.push(`start:${name}`);
		events.push(`end:${name}`);
	};
}

describe("Shutdown global deadline", () => {
	test("outlasts the sum of every step budget, the log flush and the margin", () => {
		const steps: ShutdownStep[] = [
			{ name: "first", message: "first step", timeoutMs: 10_000, run: () => undefined },
			{ name: "second", message: "second step", timeoutMs: 20_000, run: () => undefined },
		];

		// 30 s of step budgets + 5 s log flush + 5 s margin.
		expect(shutdownDeadlineMs(steps)).toBe(40_000);
	});

	test("sums the budgets of concurrent steps instead of overlapping them", () => {
		const steps: ShutdownStep[] = [
			{ name: "first", message: "first step", timeoutMs: 10_000, concurrent: true, run: () => undefined },
			{ name: "second", message: "second step", timeoutMs: 20_000, concurrent: true, run: () => undefined },
		];

		// 30 s of step budgets + 5 s log flush + 5 s margin, exactly as without the group.
		expect(shutdownDeadlineMs(steps)).toBe(40_000);
	});

	test("reserves the forceful fallback budget of a step that has one", () => {
		const steps: ShutdownStep[] = [
			{ name: "http", message: "http step", timeoutMs: 10_000, run: () => undefined, onTimeout: () => undefined },
		];

		// 10 s step + 5 s fallback + 5 s log flush + 5 s margin.
		expect(shutdownDeadlineMs(steps)).toBe(25_000);
	});
});

describe("Shutdown per-step budget", () => {
	test("reports a shutdown as in progress while its steps run", async () => {
		const shutdown = new Shutdown([]);
		const exit = stubExit();

		const stopping = shutdown.shutdown("test");
		expect(shutdown.inProgress).toBeTrue();
		await stopping;

		expect(exit.calls).toEqual([[0]]);
	});

	test("runs every later step after an earlier step misses its budget", async () => {
		let afterRan = false;
		const steps: ShutdownStep[] = [
			{
				name: "slow",
				message: "slow step",
				timeoutMs: 20,
				run: async () =>
					await new Promise<never>(() => {
						// Intentionally never settles: the per-step deadline is the behavior under test.
					}),
			},
			{
				name: "after",
				message: "after step",
				run: () => {
					afterRan = true;
				},
			},
		];
		const exit = stubExit();

		await new Shutdown(steps).shutdown("test");

		expect(afterRan).toBeTrue();
		expect(exit.calls).toEqual([[1]]);
	});

	test("holds the next step until a flagged step settles past its budget, and still counts it failed", async () => {
		const events: string[] = [];
		let releaseStep: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			releaseStep = resolve;
		});
		const steps: ShutdownStep[] = [
			{
				name: "flush",
				message: "flush step",
				timeoutMs: 20,
				awaitSettleOnTimeout: true,
				run: async () => {
					events.push("start:flush");
					await gate;
					events.push("end:flush");
				},
			},
			{
				name: "database",
				message: "database step",
				run: () => {
					events.push("start:database");
				},
			},
		];
		const exit = stubExit();
		const startedAt = Date.now();

		const stopping = new Shutdown(steps).shutdown("test");
		try {
			// Past the 20 ms budget: an abandoned step would already have let the next step start.
			await waitUntil(() => Date.now() - startedAt >= 80);
			expect(events).toEqual(["start:flush"]);
		} finally {
			releaseStep();
			await stopping;
		}

		expect(events).toEqual(["start:flush", "end:flush", "start:database"]);
		expect(exit.calls).toEqual([[1]]);
	});

	test("runs the forced fallback when the step times out", async () => {
		let fallbackRan = false;
		const steps: ShutdownStep[] = [
			{
				name: "http",
				message: "http step",
				timeoutMs: 20,
				run: async () =>
					await new Promise<never>(() => {
						// A drain that never completes.
					}),
				onTimeout: () => {
					fallbackRan = true;
				},
			},
		];
		const exit = stubExit();

		await new Shutdown(steps).shutdown("test");

		expect(fallbackRan).toBeTrue();
		expect(exit.calls).toEqual([[1]]);
	});
});

describe("Shutdown concurrent step group", () => {
	test("starts independent timer stops together while the steps around the group stay in order", async () => {
		const events: string[] = [];
		let releaseGroup: () => void = () => undefined;
		const groupGate = new Promise<void>((resolve) => {
			releaseGroup = resolve;
		});
		const steps: ShutdownStep[] = [
			{ name: "http", message: "http step", run: instantStop(events, "http") },
			{
				name: "library-watchers",
				message: "watchers step",
				timeoutMs: 60_000,
				concurrent: true,
				run: gatedStop(events, groupGate, "library-watchers"),
			},
			{
				name: "resource-allocator",
				message: "allocator step",
				timeoutMs: 60_000,
				concurrent: true,
				run: gatedStop(events, groupGate, "resource-allocator"),
			},
			{
				name: "server-rescue",
				message: "rescue step",
				timeoutMs: 60_000,
				concurrent: true,
				run: gatedStop(events, groupGate, "server-rescue"),
			},
			{ name: "event-loop-blocker", message: "blocker step", run: instantStop(events, "event-loop-blocker") },
		];
		const exit = stubExit();

		const stopping = new Shutdown(steps).shutdown("test");
		try {
			const allGroupStarted = await waitUntil(() => events.filter((event) => event.startsWith("start:")).length === 4);

			expect(allGroupStarted).toBeTrue();
			expect(events).toEqual(["start:http", "end:http", "start:library-watchers", "start:resource-allocator", "start:server-rescue"]);
		} finally {
			releaseGroup();
			await stopping;
		}

		expect(events).toEqual([
			"start:http",
			"end:http",
			"start:library-watchers",
			"start:resource-allocator",
			"start:server-rescue",
			"end:library-watchers",
			"end:resource-allocator",
			"end:server-rescue",
			"start:event-loop-blocker",
			"end:event-loop-blocker",
		]);
		expect(exit.calls).toEqual([[0]]);
	});
});

describe("Shutdown concurrent step failures", () => {
	test("reports concurrent step failures in step order after every concurrent step ran", async () => {
		const errors = stubMethod(logger, "error", () => undefined);
		activeStubs.push(errors);
		let middleRan = false;
		let afterRan = false;
		const steps: ShutdownStep[] = [
			{
				name: "first",
				message: "first step",
				concurrent: true,
				run: async () => {
					await new Promise((resolve) => {
						setTimeout(resolve, 30);
					});
					throw new Error("boom-first");
				},
			},
			{
				name: "second",
				message: "second step",
				concurrent: true,
				run: () => {
					middleRan = true;
				},
			},
			{
				name: "third",
				message: "third step",
				concurrent: true,
				run: () => {
					throw new Error("boom-third");
				},
			},
			{
				name: "after",
				message: "after step",
				run: () => {
					afterRan = true;
				},
			},
		];
		const exit = stubExit();

		await new Shutdown(steps).shutdown("test");

		expect(middleRan).toBeTrue();
		expect(afterRan).toBeTrue();
		expect(exit.calls).toEqual([[1]]);
		const stepFailureSteps = errors.calls.filter((call) => call[0] === "Shutdown step failed").map((call) => call[2]);
		expect(stepFailureSteps).toEqual([{ step: "first" }, { step: "third" }]);
		const summaries = errors.calls.filter((call) => call[0] === "Graceful shutdown finished with failed steps");
		expect(summaries).toEqual([["Graceful shutdown finished with failed steps", undefined, { failedSteps: 2 }]]);
	});

	test("runs the steps after a concurrent step misses its budget", async () => {
		const errors = stubMethod(logger, "error", () => undefined);
		activeStubs.push(errors);
		let siblingRan = false;
		let afterRan = false;
		const steps: ShutdownStep[] = [
			{
				name: "slow",
				message: "slow step",
				timeoutMs: 30,
				concurrent: true,
				run: async () =>
					await new Promise<never>(() => {
						// Intentionally never settles: the per-step deadline is the behavior under test.
					}),
			},
			{
				name: "sibling",
				message: "sibling step",
				concurrent: true,
				run: () => {
					siblingRan = true;
				},
			},
			{
				name: "after",
				message: "after step",
				run: () => {
					afterRan = true;
				},
			},
		];
		const exit = stubExit();

		await new Shutdown(steps).shutdown("test");

		expect(siblingRan).toBeTrue();
		expect(afterRan).toBeTrue();
		expect(exit.calls).toEqual([[1]]);
		const summaries = errors.calls.filter((call) => call[0] === "Graceful shutdown finished with failed steps");
		expect(summaries).toEqual([["Graceful shutdown finished with failed steps", undefined, { failedSteps: 1 }]]);
	});
});

describe("Shutdown repeated signal log flush", () => {
	test("exits after the flush budget when a repeated signal meets a hung log sink", async () => {
		const events: string[] = [];
		const run = startCapturedSignalShutdown(events, async () => {
			events.push("flush:start");
			await new Promise<never>(() => {
				// A dead mount: the sink never settles.
			});
		});

		run.signal("SIGTERM");
		await waitUntil(() => run.stepEntered());
		run.signal("SIGTERM");
		await waitUntil(() => run.exit.calls.length > 0);

		expect(events).toEqual(["flush:start", "exit:1"]);
		expect(run.exit.calls).toEqual([[1]]);
	});

	test("flushes before exiting when a repeated signal meets a fast log sink", async () => {
		const events: string[] = [];
		const run = startCapturedSignalShutdown(events, async () => {
			events.push("flush:start");
			await new Promise((resolve) => {
				setTimeout(resolve, 5);
			});
			events.push("flush:done");
		});

		run.signal("SIGTERM");
		await waitUntil(() => run.stepEntered());
		run.signal("SIGTERM");
		await waitUntil(() => run.exit.calls.length > 0);

		expect(events).toEqual(["flush:start", "flush:done", "exit:1"]);
		expect(run.exit.calls).toEqual([[1]]);
	});

	test("exits again on a third signal while the log flush hangs", async () => {
		const events: string[] = [];
		const run = startCapturedSignalShutdown(events, async () => {
			events.push("flush:start");
			await new Promise<never>(() => {
				// A dead mount: the sink never settles.
			});
		});

		run.signal("SIGTERM");
		await waitUntil(() => run.stepEntered());
		run.signal("SIGTERM");
		await waitUntil(() => run.exit.calls.length > 0);
		run.signal("SIGINT");
		await waitUntil(() => run.exit.calls.length >= 2);

		expect(events).toEqual(["flush:start", "exit:1", "flush:start", "exit:1"]);
		expect(run.exit.calls).toEqual([[1], [1]]);
	});
});

describe("Shutdown fatal errors", () => {
	test("uncaughtException exits non-zero even when every shutdown step succeeds", async () => {
		const events: string[] = [];
		const fatal = stubMethod(logger, "fatal", () => undefined);
		activeStubs.push(fatal);
		const run = startCapturedSignalShutdown(events, async () => undefined, 1);

		run.uncaughtException(new Error("top-level crash"));
		await waitUntil(() => run.stepEntered());
		run.release();
		await waitUntil(() => run.exit.calls.length > 0);

		expect(events).toEqual(["exit:1"]);
		expect(run.exit.calls).toEqual([[1]]);
		expect(fatal.calls.map((call) => call[0])).toEqual(["Uncaught exception"]);
	});

	test("unhandledRejection logs at fatal level, shuts down gracefully and exits non-zero", async () => {
		const events: string[] = [];
		const fatal = stubMethod(logger, "fatal", () => undefined);
		activeStubs.push(fatal);
		const run = startCapturedSignalShutdown(events, async () => undefined, 1);

		run.unhandledRejection(new Error("detached failure"), Promise.resolve());
		await waitUntil(() => run.stepEntered());
		run.release();
		await waitUntil(() => run.exit.calls.length > 0);

		expect(events).toEqual(["exit:1"]);
		expect(run.exit.calls).toEqual([[1]]);
		expect(fatal.calls.map((call) => call[0])).toEqual(["Unhandled rejection"]);
	});
});
