import { AsyncLocalStorage } from "node:async_hooks";

import { env } from "@/config/env.config";

/**
 * Benchmark-only label for SQLite statements. Outside a labelled call the scope
 * is `background` (worker polls, watchers, maintenance and request work outside
 * the service being traced). A `request` label is attached by the code under
 * measurement, so a statement trace can separate it from everything else that
 * shares the connection.
 */
export type QueryScope = "request" | "background";

const queryScopeStore = new AsyncLocalStorage<QueryScope>();

/** Set by `bun run benchmark --query-trace-ms=<n>`; never set in production. */
export const queryTracingEnabled = env.REELVAULT_BENCH_QUERY_TRACE_MS !== undefined;

export function currentQueryScope(): QueryScope {
	return queryScopeStore.getStore() ?? "background";
}

export function runWithQueryScope<T>(scope: QueryScope, run: () => T): T {
	return queryScopeStore.run(scope, run);
}
