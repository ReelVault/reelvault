import { readFileSync } from "node:fs";

const VM_RSS_PATTERN = /VmRSS:\s+(\d+)\s+kB/;
/** Fields after the parenthesized comm in /proc stat are whitespace-separated. */
const STAT_FIELDS_PATTERN = /\s+/;
/** Linux reports /proc stat times in USER_HZ ticks; USER_HZ is always 100 on Linux. */
const USER_HZ = 100;

export interface RssSummary {
	startBytes?: number;
	peakBytes?: number;
	endBytes?: number;
}

/**
 * Reads a process's resident set size from /proc. Linux-only: returns
 * undefined on other platforms or once the process is gone.
 */
export function readProcessRssBytes(pid: number): number | undefined {
	try {
		const status = readFileSync(`/proc/${pid}/status`, "utf-8");
		const match = VM_RSS_PATTERN.exec(status);

		return match ? Number(match[1]) * 1024 : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Samples a process's RSS every `intervalMs` until stopped. The returned
 * stop() captures one final sample and reports the summary. The timer is
 * unref'd so it never keeps the benchmark process alive.
 */
export function startRssSampler(pid: number, intervalMs: number, onSummary: (summary: RssSummary) => void): () => void {
	const summary: RssSummary = {};
	const capture = (rss: number): void => {
		summary.startBytes ??= rss;
		summary.peakBytes = Math.max(summary.peakBytes ?? 0, rss);
		summary.endBytes = rss;
	};
	const timer = setInterval(() => {
		const rss = readProcessRssBytes(pid);
		if (rss !== undefined) capture(rss);
	}, intervalMs);
	timer.unref();

	return () => {
		clearInterval(timer);
		const rss = readProcessRssBytes(pid);
		if (rss !== undefined) capture(rss);

		onSummary(summary);
	};
}

export interface CpuSummary {
	/** Consumed CPU milliseconds at the first sample. */
	startMs?: number;
	/** Consumed CPU milliseconds at the last sample. */
	endMs?: number;
	/** CPU milliseconds consumed between the first and the last sample. */
	deltaMs?: number;
}

/** Reads the process's consumed CPU time (user + system) in ms from /proc. Linux-only. */
function readProcessCpuMs(pid: number): number | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
		const close = stat.lastIndexOf(")");
		if (close === -1) return undefined;

		// Fields after the parenthesized comm: state is field 3, utime field 14, stime field 15.
		const fields = stat
			.slice(close + 1)
			.trim()
			.split(STAT_FIELDS_PATTERN);
		const utime = Number(fields[11]);
		const stime = Number(fields[12]);
		if (!(Number.isFinite(utime) && Number.isFinite(stime))) return undefined;

		return ((utime + stime) / USER_HZ) * 1000;
	} catch {
		return undefined;
	}
}

/**
 * Samples a process's consumed CPU time every `intervalMs` until stopped. The
 * first sample is taken immediately, so `deltaMs` covers the whole window; the
 * returned stop() captures one final sample and reports the summary. The timer
 * is unref'd so it never keeps the benchmark process alive.
 */
export function startCpuSampler(pid: number, intervalMs: number, onSummary: (summary: CpuSummary) => void): () => void {
	const summary: CpuSummary = {};
	const capture = (ms: number): void => {
		summary.startMs ??= ms;
		summary.endMs = ms;
		summary.deltaMs = summary.endMs - summary.startMs;
	};

	const initial = readProcessCpuMs(pid);
	if (initial !== undefined) capture(initial);

	const timer = setInterval(() => {
		const ms = readProcessCpuMs(pid);
		if (ms !== undefined) capture(ms);
	}, intervalMs);
	timer.unref();

	return () => {
		clearInterval(timer);
		const ms = readProcessCpuMs(pid);
		if (ms !== undefined) capture(ms);

		onSummary(summary);
	};
}

export interface ProcessSample {
	rss: RssSummary;
	cpu: CpuSummary;
}

/**
 * Samples a process's RSS and CPU time together over one measured window; the returned stop()
 * ends both samplers and returns what they saw. Linux-only, like the readers it uses.
 */
export function startProcessSampler(pid: number, intervalMs: number): () => ProcessSample {
	const sample: ProcessSample = { rss: {}, cpu: {} };
	const stopRss = startRssSampler(pid, intervalMs, (rss) => {
		sample.rss = rss;
	});
	const stopCpu = startCpuSampler(pid, intervalMs, (cpu) => {
		sample.cpu = cpu;
	});

	return () => {
		stopRss();
		stopCpu();

		return sample;
	};
}

/** Resource cost attributed to one successful request of a measured window. */
export interface RequestResourceMetrics {
	/** RSS change over the window per successful request, bytes. Allocator retention keeps RSS from falling, so read it as a trend. */
	rssDeltaBytesPerRequest?: number;
	/** CPU milliseconds per successful request. */
	cpuMsPerRequest?: number;
	/** CPU microseconds per successful request (the same number, in a unit that stays readable for fast requests). */
	cpuMicrosPerRequest?: number;
}

/**
 * Divides one process sample by the requests that succeeded in the same window.
 * A window with no successes has no per-request cost to report.
 */
export function perRequestResources(sample: ProcessSample, successes: number): RequestResourceMetrics {
	if (successes <= 0) return {};

	const result: RequestResourceMetrics = {};
	if (sample.rss.startBytes !== undefined && sample.rss.endBytes !== undefined) {
		result.rssDeltaBytesPerRequest = (sample.rss.endBytes - sample.rss.startBytes) / successes;
	}
	if (sample.cpu.deltaMs !== undefined) {
		result.cpuMsPerRequest = sample.cpu.deltaMs / successes;
		result.cpuMicrosPerRequest = (sample.cpu.deltaMs * 1000) / successes;
	}

	return result;
}

export interface EventLoopLagSummary {
	samples: number;
	meanMs: number;
	p95Ms: number;
	maxMs: number;
}

/**
 * Samples how late a timer fires every `intervalMs` until stopped; lateness is
 * the event loop being blocked. The timer is unref'd so it never keeps the
 * process alive.
 */
export function startEventLoopLagSampler(intervalMs = 50): () => EventLoopLagSummary {
	const lags: number[] = [];
	let expectedAt = performance.now() + intervalMs;
	const timer = setInterval(() => {
		const now = performance.now();
		lags.push(Math.max(0, now - expectedAt));
		expectedAt = now + intervalMs;
	}, intervalMs);
	timer.unref();

	return () => {
		clearInterval(timer);
		if (lags.length === 0) return { samples: 0, meanMs: 0, p95Ms: 0, maxMs: 0 };
		const sorted = lags.toSorted((left, right) => left - right);
		const total = lags.reduce((sum, value) => sum + value, 0);

		return {
			samples: lags.length,
			meanMs: total / lags.length,
			p95Ms: sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? 0,
			maxMs: sorted[sorted.length - 1] ?? 0,
		};
	};
}
