import { linearSlope } from "./trend.utils";

/** One unit line of the JSONL history (a header line carries the run's environment instead). */
export interface HistoryEntry {
	at: string;
	file: string;
	kind: "bench" | "compare" | "task";
	name: string;
	/** Metric name for numeric lines ("p50 ms", "req/s", ...); absent for compare/ok-only lines. */
	metric?: string;
	value?: number;
	higherIsBetter?: boolean;
	verdict?: string | null;
	winner?: string;
	equalOk?: boolean;
	ok?: boolean;
}

/** Aggregated view of one unit/metric over the history window. */
export interface HistorySummary {
	id: string;
	file: string;
	name: string;
	metric?: string;
	higherIsBetter: boolean;
	runs: number;
	first: number;
	last: number;
	median: number;
	/** Linear slope over the window, percent of the median per run (0 = flat). */
	slopePercent: number;
	lastAt: string;
}

const WINDOW = 20;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Parses JSONL history lines, silently skipping malformed or header lines. */
export function parseHistoryLines(lines: readonly string[]): HistoryEntry[] {
	const entries: HistoryEntry[] = [];
	for (const line of lines) {
		if (line.trim().length === 0) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isRecord(parsed)) continue;
		if (typeof parsed.file !== "string" || typeof parsed.name !== "string" || typeof parsed.at !== "string") continue;
		if (parsed.kind !== "bench" && parsed.kind !== "compare" && parsed.kind !== "task") continue;
		const value = finiteNumber(parsed.value);
		entries.push({
			at: parsed.at,
			file: parsed.file,
			kind: parsed.kind,
			name: parsed.name,
			...(typeof parsed.metric === "string" ? { metric: parsed.metric } : {}),
			...(value === undefined ? {} : { value }),
			...(typeof parsed.higherIsBetter === "boolean" ? { higherIsBetter: parsed.higherIsBetter } : {}),
			...(parsed.verdict === null || typeof parsed.verdict === "string" ? { verdict: parsed.verdict } : {}),
			...(typeof parsed.winner === "string" ? { winner: parsed.winner } : {}),
			...(typeof parsed.equalOk === "boolean" ? { equalOk: parsed.equalOk } : {}),
			...(typeof parsed.ok === "boolean" ? { ok: parsed.ok } : {}),
		});
	}

	return entries;
}

function medianOf(values: readonly number[]): number {
	const sorted = values.toSorted((left, right) => left - right);
	const middle = Math.floor(sorted.length / 2);
	if (sorted.length % 2 === 1) return sorted[middle] ?? 0;

	return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/**
 * One row per unit/metric with the last `window` numeric entries: first/last
 * value, median and the linear slope as a percentage of the median per run.
 * A flat metric has slope 0; a rising latency has a positive slope.
 */
export function summarizeHistory(entries: readonly HistoryEntry[], window = WINDOW): HistorySummary[] {
	const series = new Map<string, HistoryEntry[]>();
	for (const entry of entries) {
		if (entry.value === undefined) continue;
		const id = `${entry.file}/${entry.name}/${entry.metric ?? "value"}`;
		const list = series.get(id) ?? [];
		list.push(entry);
		series.set(id, list);
	}

	const summaries: HistorySummary[] = [];
	for (const [id, list] of series) {
		const recent = list.slice(-window);
		const values = recent.map((entry) => entry.value ?? 0);
		const [firstEntry] = recent;
		const lastEntry = recent[recent.length - 1];
		if (!firstEntry || !lastEntry) continue;
		const median = medianOf(values);
		const slope = linearSlope(values);
		summaries.push({
			id,
			file: lastEntry.file,
			name: lastEntry.name,
			...(lastEntry.metric === undefined ? {} : { metric: lastEntry.metric }),
			higherIsBetter: lastEntry.higherIsBetter ?? false,
			runs: recent.length,
			first: firstEntry.value ?? 0,
			last: lastEntry.value ?? 0,
			median,
			slopePercent: median === 0 ? 0 : (slope / Math.abs(median)) * 100,
			lastAt: lastEntry.at,
		});
	}

	return summaries.toSorted((left, right) => Math.abs(right.slopePercent) - Math.abs(left.slopePercent));
}
