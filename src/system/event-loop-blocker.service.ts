import jsc from "bun:jsc";

import { RecurringTimer } from "@/utils/async/recurring-timer.utils";
import { createLogger } from "@/utils/logging/logger.utils";

/** A timer that fires this much later than planned means the JavaScript thread was busy that long. */
const BLOCK_THRESHOLD_MS = 500;
const PROBE_INTERVAL_MS = 100;
/** Bun's sampling-profiler interval is in microseconds; 10 ms still yields ~50 samples across a 500 ms block. */
const PROFILER_SAMPLE_INTERVAL_US = 10_000;
const REPORTED_CULPRITS = 3;
const STACK_DEPTH = 4;

export interface ProfilerFrame {
	name?: string;
	/** Native frames carry no source. */
	sourceURL?: string;
	line?: number;
}

export interface ProfilerTrace {
	frames: ProfilerFrame[];
}

export interface BlockCulprit {
	/** Share of the samples taken during the block that ended in this stack, 0–1. */
	share: number;
	stack: string;
}

const NO_LINE = 4_294_967_295;

function describeFrame(frame: ProfilerFrame): string {
	const name = frame.name === undefined || frame.name === "" ? "<anonymous>" : frame.name;
	if (frame.sourceURL === undefined || frame.sourceURL === "") return `${name} (native)`;
	const file = frame.sourceURL.split("/").slice(-2).join("/");

	return frame.line === undefined || frame.line === NO_LINE ? `${name} (${file})` : `${name} (${file}:${frame.line})`;
}

/** Groups the samples of one block by the top of their stack, most frequent first. */
export function summarizeBlock(traces: readonly ProfilerTrace[]): BlockCulprit[] {
	const counts = new Map<string, number>();
	for (const trace of traces) {
		if (trace.frames.length === 0) continue;
		const stack = trace.frames
			.slice(0, STACK_DEPTH)
			.map((frame) => describeFrame(frame))
			.join(" < ");
		counts.set(stack, (counts.get(stack) ?? 0) + 1);
	}
	const total = [...counts.values()].reduce((sum, count) => sum + count, 0);

	return [...counts.entries()]
		.toSorted((first, second) => second[1] - first[1])
		.slice(0, REPORTED_CULPRITS)
		.map(([stack, count]) => ({ share: Math.round((count / total) * 100) / 100, stack }));
}

function profilerFunction(name: string, args: unknown[] = []): (() => unknown) | undefined {
	const candidate: unknown = Reflect.get(jsc, name);
	if (typeof candidate !== "function") return undefined;

	return () => {
		const result: unknown = Reflect.apply(candidate, jsc, args);

		return result;
	};
}

/** `bun:jsc` ships these two functions without type declarations. */
function launchSamplingProfiler(): void {
	profilerFunction("startSamplingProfiler", [undefined, PROFILER_SAMPLE_INTERVAL_US])?.();
}

function isProfilerFrame(value: unknown): value is ProfilerFrame {
	return typeof value === "object" && value !== null;
}

function isProfilerTrace(value: unknown): value is ProfilerTrace {
	return (
		typeof value === "object" && value !== null && "frames" in value && Array.isArray(value.frames) && value.frames.every(isProfilerFrame)
	);
}

function drainProfilerTraces(): ProfilerTrace[] {
	const drained = profilerFunction("samplingProfilerStackTraces")?.();
	if (typeof drained !== "object" || drained === null || !("traces" in drained) || !Array.isArray(drained.traces)) return [];

	return drained.traces.filter((trace): trace is ProfilerTrace => isProfilerTrace(trace));
}

/**
 * Event-loop block detector. The server freezes whenever one synchronous call holds the JavaScript thread
 * (a big hash, a SQLite statement, a huge JSON parse), and nothing in a log says which call it was. A
 * sampling profiler records the stack of the running code about once every 10 ms; a 100 ms probe drains it
 * and throws the samples away while the loop is healthy. When a probe fires 500 ms or more late, the samples
 * it drains are the stacks that were running during the block, and the top ones are logged.
 */
export class EventLoopBlockerService {
	readonly serviceName = "EventLoopBlockerService";
	private readonly logger: Pick<ReturnType<typeof createLogger>, "warn">;
	private readonly probe = new RecurringTimer(() => this.check(), PROBE_INTERVAL_MS);
	private lastProbeAt = 0;
	private profilerStarted = false;

	private readonly now: () => number;
	private readonly drain: () => ProfilerTrace[];
	private readonly startProfiler: () => void;

	constructor(
		now?: () => number,
		drain?: () => ProfilerTrace[],
		startProfiler?: () => void,
		logger?: Pick<ReturnType<typeof createLogger>, "warn">,
	) {
		this.logger = logger ?? createLogger("EventLoopBlockerService");
		this.now = now ?? (() => performance.now());
		this.drain = drain ?? drainProfilerTraces;
		this.startProfiler = startProfiler ?? launchSamplingProfiler;
	}

	init(): void {
		if (this.probe.running) return;

		try {
			if (!this.profilerStarted) this.startProfiler();
			this.profilerStarted = true;
		} catch (error) {
			this.logger.warn("Sampling profiler unavailable — blocks are reported without a culprit", { error: String(error) });
		}
		this.lastProbeAt = this.now();
		this.probe.start();
	}

	shutdown(): void {
		this.probe.stop();
	}

	/** Runs on every probe; exposed so tests can drive it without timers. */
	check(): void {
		const now = this.now();
		const lagMs = now - this.lastProbeAt - PROBE_INTERVAL_MS;
		this.lastProbeAt = now;
		const traces = this.profilerStarted ? this.drain() : [];
		if (lagMs < BLOCK_THRESHOLD_MS) return;

		this.logger.warn("Event loop was blocked", {
			blockedMs: Math.round(lagMs),
			samples: traces.length,
			culprits: summarizeBlock(traces),
		});
	}
}

export const eventLoopBlockerService = new EventLoopBlockerService();
