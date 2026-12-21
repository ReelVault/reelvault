// blocks: ok-file — the trace file is a developer option, off in normal operation
import type { Database } from "bun:sqlite";
import { appendFileSync } from "node:fs";

import type { Logger } from "drizzle-orm/logger";

import { env } from "@/config/env.config";
import { currentQueryScope, type QueryScope } from "@/utils/http/query-scope.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { roundTo } from "@/utils/math/math.utils";

const log = createLogger("QueryLogger");

export interface QueryTraceRecord {
	scope: QueryScope;
	query: string;
	/** Safe descriptors of the bound values (type and length only), never raw parameters. */
	params: string[];
	durationMs: number;
}

/** Bound values can be session tokens, password hashes or invite links; logs only ever see type + length. */
function summarizeQueryParams(params: unknown[]): string[] {
	return params.map((param) => {
		if (param === null) return "null";
		if (param === undefined) return "undefined";
		if (typeof param === "string") return `string(${param.length})`;
		if (param instanceof Uint8Array) return `bytes(${param.byteLength})`;

		return typeof param;
	});
}

/** Bound the in-process trace: one request can execute thousands of statements. */
const TRACE_BUFFER_LIMIT = 10_000;
/** Shared by every logger instance (main and transaction connections) in one process. */
const traceRecords: QueryTraceRecord[] = [];
/** Benchmark-only sink for a spawned server: its stdout log is only written at process exit. */
const traceFile = env.REELVAULT_BENCH_QUERY_TRACE_FILE;

/** Takes the in-process statement trace (benchmarks only); empty when tracing is off. */
export function drainQueryTrace(): QueryTraceRecord[] {
	return traceRecords.splice(0);
}

export interface QueryLoggerOptions {
	enabled?: boolean | undefined;
	slowThresholdMs?: number | undefined;
	/** Benchmark-only per-statement trace threshold (ms), set from the run's env. */
	traceThresholdMs?: number | undefined;
}

/** `bun run benchmark --query-trace-ms=<n>` sets this; production never does. */
function benchmarkTraceThreshold(): number | undefined {
	return env.REELVAULT_BENCH_QUERY_TRACE_MS;
}

export class DatabaseQueryLogger implements Logger {
	private enabled: boolean;
	private readonly slowThresholdMs: number;
	private readonly traceThresholdMs: number | undefined;
	private queryCount = 0;
	private slowQueryCount = 0;

	constructor(options?: QueryLoggerOptions) {
		this.enabled = options?.enabled ?? false;
		this.slowThresholdMs = options?.slowThresholdMs ?? 100;
		this.traceThresholdMs = options?.traceThresholdMs ?? benchmarkTraceThreshold();
	}

	private isActive(): boolean {
		return this.enabled || this.traceThresholdMs !== undefined;
	}

	isEnabled(): boolean {
		return this.isActive();
	}

	/**
	 * Enables counting after construction (statement-count audits). Timing
	 * instrumentation is wired into the sqlite client only at construction, so a
	 * late enable counts statements without the logging proxy's distortion.
	 */
	setEnabled(enabled: boolean): void {
		this.enabled = enabled;
	}

	// Called by Drizzle right before a statement executes; used for counting only.
	// Actual duration is reported by the instrumented statement via `recordQuery`.
	logQuery(_query: string, _params: unknown[]): void {
		if (!this.isActive()) return;

		this.queryCount++;
	}

	recordQuery(query: string, params: unknown[], durationMs: number): void {
		if (!this.isActive()) return;

		if (this.traceThresholdMs !== undefined && durationMs >= this.traceThresholdMs) {
			const scope = currentQueryScope();
			const paramSummary = summarizeQueryParams(params);
			if (traceRecords.length < TRACE_BUFFER_LIMIT) traceRecords.push({ scope, query, params: paramSummary, durationMs });
			if (traceFile) {
				// The benchmark trace file is raw JSON written synchronously, outside the sanitizer;
				// only the safe parameter summary is allowed in it.
				appendFileSync(traceFile, `${JSON.stringify({ time: Date.now(), scope, query, paramSummary, durationMs })}\n`);
			} else {
				log.info("SQL statement", {
					scope,
					query: query.slice(0, 2000),
					paramSummary,
					durationMs,
				});
			}
		}

		if (durationMs >= this.slowThresholdMs) {
			this.slowQueryCount++;
			log.warn("Slow query detected", {
				scope: currentQueryScope(),
				query: query.slice(0, 500),
				paramSummary: summarizeQueryParams(params),
				durationMs,
				slowThresholdMs: this.slowThresholdMs,
			});
		} else if (this.traceThresholdMs === undefined) {
			log.debug("Query executed", {
				query: query.slice(0, 300),
				durationMs,
			});
		}
	}

	getStats(): { queryCount: number; slowQueryCount: number } {
		return { queryCount: this.queryCount, slowQueryCount: this.slowQueryCount };
	}

	resetStats(): void {
		this.queryCount = 0;
		this.slowQueryCount = 0;
	}
}

const timedStatementMethods = new Set(["run", "all", "get", "values"]);

type BunQueryStatement = ReturnType<Database["query"]>;

function instrumentStatement(statement: BunQueryStatement, query: string, logger: DatabaseQueryLogger): BunQueryStatement {
	return new Proxy(statement, {
		get(target, property, receiver) {
			if (typeof property === "string" && timedStatementMethods.has(property)) {
				const original: unknown = Reflect.get(target, property, receiver);
				if (typeof original !== "function") return original;

				return (...args: unknown[]): unknown => {
					const start = performance.now();
					try {
						const result: unknown = original.apply(target, args);

						return result;
					} finally {
						logger.recordQuery(query, args, roundTo(performance.now() - start, 3));
					}
				};
			}

			const value: unknown = Reflect.get(target, property, receiver);
			const bound: unknown = typeof value === "function" ? value.bind(target) : value;

			return bound;
		},
	});
}

/**
 * Wraps the bun:sqlite client so statement execution time can be measured around the
 * actual native call (Drizzle's Logger has no "query finished" hook). Returns the client
 * unchanged when logging is disabled.
 */
export function instrumentSqliteClient(client: Database, logger: DatabaseQueryLogger): Database {
	if (!logger.isEnabled()) return client;

	const prepareStatement = (statement: BunQueryStatement, sql: string) => instrumentStatement(statement, sql, logger);

	return new Proxy(client, {
		get(target, property) {
			if (property === "query") {
				return (query: string) => prepareStatement(target.query(query), query);
			}

			if (property === "prepare") {
				return (query: string) => prepareStatement(target.prepare(query), query);
			}

			const value: unknown = Reflect.get(target, property);
			const bound: unknown = typeof value === "function" ? value.bind(target) : value;

			return bound;
		},
	});
}
