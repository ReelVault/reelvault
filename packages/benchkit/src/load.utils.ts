import { percentile } from "./latency.utils";

export interface LoadSample {
	/** Whether one unit of work succeeded (e.g. HTTP 2xx). */
	ok: boolean;
	/** Per-request counters (bytes, segments, ...) summed into the result. */
	metrics?: Record<string, number> | undefined;
}

/** One second of the measured window: a degradation inside the window is otherwise averaged away. */
export interface LoadBucket {
	/** Bucket start, ms from the warmup boundary. */
	offsetMs: number;
	requests: number;
	successes: number;
	failures: number;
	p95Ms: number;
}

export interface LoadWindowResult {
	/** Counted (post-warmup) requests. */
	requests: number;
	successes: number;
	failures: number;
	/** Post-warmup latencies of every counted request, success or not. */
	latencies: number[];
	/** Post-warmup latencies of successful requests only. */
	successLatencies: number[];
	/** Summed per-request counters (post-warmup requests only). */
	metrics: Record<string, number>;
	/** Achieved measured span in ms: from the warmup boundary to the last counted completion. */
	elapsedMs: number;
	/** Per-second counts and p95 over the measured window. */
	buckets: LoadBucket[];
}

/** `closed` keeps workers busy; `open` issues requests on a fixed arrival schedule. */
export type LoadMode = "closed" | "open";

/** Timing, cancellation and warmup-boundary settings shared by load windows and scenarios. */
export interface LoadWindowTimingOptions {
	concurrency: number;
	/** Discard every request started before `startedAt + warmupMs`. */
	warmupMs: number;
	/** Keep working until `startedAt + warmupMs + durationMs`. */
	durationMs: number;
	/** Default `closed`. `open` needs `arrivalRate` and measures response time from the intended start. */
	mode?: LoadMode | undefined;
	/** Target requests per second in open mode; the server's own speed never changes the schedule. */
	arrivalRate?: number | undefined;
	/** Per-request deadline: the signal aborts and the request counts as a failed sample with its latency. */
	timeoutMs?: number | undefined;
	/** Caller cancellation, combined with the per-request timeout. */
	signal?: AbortSignal | undefined;
	/** Called once, when the first request starts after the warmup window. */
	onWarmupEnd?: (() => void) | undefined;
}

export interface LoadWindowOptions extends LoadWindowTimingOptions {
	/** Performs one unit of work; thrown errors count as a failed sample. */
	work: (workerIndex: number, requestIndex: number, signal: AbortSignal | undefined) => Promise<LoadSample>;
}

function combineSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
	const present = signals.filter((signal): signal is AbortSignal => signal !== undefined);
	if (present.length <= 1) return present[0];

	return AbortSignal.any(present);
}

/**
 * Resolves with `run`, or rejects as soon as `signal` aborts. The abandoned
 * promise is settled into a value so a late rejection cannot crash the process,
 * and the abort listener is removed once the race settles.
 */
async function beforeDeadline<T>(run: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return run;
	const settled = (async () => {
		try {
			return { ok: true as const, value: await run };
		} catch (error) {
			return { ok: false as const, error };
		}
	})();
	if (signal.aborted) throw new Error("load request aborted");
	let listener: (() => void) | undefined;
	const aborted = new Promise<never>((_resolve, reject) => {
		listener = () => reject(new Error("load request aborted"));
		signal.addEventListener("abort", listener, { once: true });
	});
	try {
		const result = await Promise.race([settled, aborted]);
		if (!result.ok) throw result.error;

		return result.value;
	} finally {
		if (listener) signal.removeEventListener("abort", listener);
	}
}

/** One request with its timeout and caller cancellation attached. */
async function executeRequest(options: LoadWindowOptions, workerIndex: number, requestIndex: number): Promise<LoadSample> {
	const timeoutController = options.timeoutMs === undefined ? undefined : new AbortController();
	const timeoutId = timeoutController ? setTimeout(() => timeoutController.abort(), options.timeoutMs) : undefined;
	const signal = combineSignals(options.signal, timeoutController?.signal);
	try {
		return await beforeDeadline(options.work(workerIndex, requestIndex, signal), signal);
	} catch {
		return { ok: false };
	} finally {
		if (timeoutId !== undefined) clearTimeout(timeoutId);
	}
}

interface WindowCollector {
	record: (startedAt: number, finishedAt: number, sample: LoadSample) => void;
	result: () => LoadWindowResult;
}

/** Keeps only samples whose request started after the warmup boundary. */
const BUCKET_MS = 1_000;

function createCollector(warmupEndsAt: number): WindowCollector {
	const latencies: number[] = [];
	const successLatencies: number[] = [];
	const metrics: Record<string, number> = {};
	const bucketLatencies = new Map<number, number[]>();
	const bucketFailures = new Map<number, number>();
	let requests = 0;
	let successes = 0;
	let failures = 0;
	let lastCountedFinishedAt = 0;

	return {
		record: (startedAt, finishedAt, sample) => {
			if (startedAt < warmupEndsAt) return;
			requests++;
			const latencyMs = finishedAt - startedAt;
			latencies.push(latencyMs);
			lastCountedFinishedAt = Math.max(lastCountedFinishedAt, finishedAt);
			if (sample.ok) {
				successes++;
				successLatencies.push(latencyMs);
			} else {
				failures++;
			}

			const bucket = Math.floor((finishedAt - warmupEndsAt) / BUCKET_MS);
			const bucketList = bucketLatencies.get(bucket) ?? [];
			bucketList.push(latencyMs);
			bucketLatencies.set(bucket, bucketList);
			if (!sample.ok) bucketFailures.set(bucket, (bucketFailures.get(bucket) ?? 0) + 1);

			for (const [key, value] of Object.entries(sample.metrics ?? {})) metrics[key] = (metrics[key] ?? 0) + value;
		},
		result: () => ({
			requests,
			successes,
			failures,
			latencies,
			successLatencies,
			metrics,
			elapsedMs: requests === 0 ? 0 : Math.max(lastCountedFinishedAt - warmupEndsAt, 0),
			buckets: [...bucketLatencies.entries()]
				.toSorted(([left], [right]) => left - right)
				.map(([bucket, values]) => ({
					offsetMs: bucket * BUCKET_MS,
					requests: values.length,
					failures: bucketFailures.get(bucket) ?? 0,
					successes: values.length - (bucketFailures.get(bucket) ?? 0),
					p95Ms: percentile(values, 95),
				})),
		}),
	};
}

/**
 * Load window with two modes:
 *   - `closed` (default): `concurrency` workers loop until the deadline. Real
 *     clients behave this way, but a stalled server silently stops being asked.
 *   - `open`: each issuer keeps an independent arrival schedule; response time
 *     is measured from the intended start, so a request that queues behind a
 *     slow server shows the delay instead of being omitted. `arrivalRate` is
 *     the total rate, `concurrency` caps requests in flight per schedule.
 * Either way every request carries an abort signal (caller cancellation plus
 * `timeoutMs`) and an overrunning request counts as a failed sample.
 */
export async function runLoadWindow(options: LoadWindowOptions): Promise<LoadWindowResult> {
	const startedAt = performance.now();
	const warmupEndsAt = startedAt + options.warmupMs;
	const runDeadline = warmupEndsAt + options.durationMs;
	const collector = createCollector(warmupEndsAt);
	let warmupEnded = false;
	const markWarmup = (at: number): void => {
		if (warmupEnded || at < warmupEndsAt) return;
		warmupEnded = true;
		options.onWarmupEnd?.();
	};

	if (options.mode === "open") {
		const rate = options.arrivalRate;
		if (rate === undefined || rate <= 0) throw new Error("[benchkit] open-loop mode needs a positive arrivalRate");
		const intervalMs = 1000 / rate;
		const issuers = Array.from({ length: Math.max(options.concurrency, 1) }, (_, workerIndex) =>
			(async () => {
				// Issuer w starts at w·interval and fires every concurrency·interval:
				// together they produce exactly `rate` requests per second.
				let intendedStart = startedAt + workerIndex * intervalMs;
				let requestIndex = 0;
				while (intendedStart < runDeadline) {
					const waitMs = intendedStart - performance.now();
					if (waitMs > 0) await Bun.sleep(waitMs);
					markWarmup(intendedStart);
					const scheduledAt = intendedStart;
					intendedStart += intervalMs * Math.max(options.concurrency, 1);
					const sample = await executeRequest(options, workerIndex, requestIndex);
					collector.record(scheduledAt, performance.now(), sample);
					requestIndex++;
				}
			})(),
		);
		await Promise.all(issuers);

		return collector.result();
	}

	const worker = async (workerIndex: number): Promise<void> => {
		let requestIndex = 0;
		while (performance.now() < runDeadline) {
			const requestStartedAt = performance.now();
			markWarmup(requestStartedAt);
			const sample = await executeRequest(options, workerIndex, requestIndex);
			collector.record(requestStartedAt, performance.now(), sample);
			requestIndex++;
		}
	};
	await Promise.all(Array.from({ length: options.concurrency }, (_, workerIndex) => worker(workerIndex)));

	return collector.result();
}

/** Extracts segment file names from an HLS media playlist (.m4s / .ts lines). */
// A segment URI may carry the session generation as a query (`seg_0.m4s?g=1`);
// the path is what identifies a segment, so the extension check ignores it.
const SEGMENT_LINE = /\.(?:m4s|ts)(?:\?[^#\s]*)?$/;

export function parseSegments(playlist: string): string[] {
	return playlist
		.split("\n")
		.filter((line) => SEGMENT_LINE.test(line.trimEnd()))
		.map((line) => line.trim().split("/").pop() ?? "");
}

/**
 * Rotating identity index: worker w starts at w·stride and advances by one per request, so the
 * requests of one worker spread over every identity instead of piling onto one (per-user limits,
 * per-user caches and per-user locks then behave as with many real clients).
 */
export function identityIndexFor(workerIndex: number, requestIndex: number, count: number, stride = 997): number {
	return (workerIndex * stride + requestIndex) % Math.max(count, 1);
}

/**
 * A synthetic client IP in `10.<subnet>.x.x`, one per worker, for `x-forwarded-for`. Give each suite
 * its own subnet so per-IP state (rate limits, sessions) stays inside the suite.
 */
export function subnetIp(subnet: number, workerIndex: number): string {
	return `10.${subnet}.${Math.floor(workerIndex / 250) % 250}.${(workerIndex % 250) + 1}`;
}

/** Knuth's multiplicative hash constant; spreads consecutive request indexes over the mix. */
const MIX_MULTIPLIER = 2654435761;

/**
 * A deterministic weighted traffic mix: entry weights sum to 1, and the same request index always
 * picks the same entry, so every run replays the same sequence. Weights are resolved to 0.1%; an
 * index past the last threshold picks the first entry.
 */
export function weightedMix<T>(entries: ReadonlyArray<readonly [T, number]>, multiplier = MIX_MULTIPLIER): (index: number) => T {
	const [first] = entries;
	if (!first) throw new Error("[benchkit] weightedMix needs at least one entry");

	return (index) => {
		const draw = (index * multiplier) % 1000;
		let threshold = 0;
		for (const [entry, weight] of entries) {
			threshold += weight * 1000;
			if (draw < threshold) return entry;
		}

		return first[0];
	};
}
