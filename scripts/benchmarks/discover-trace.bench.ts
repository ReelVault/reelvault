import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
	type HttpScenarioResult,
	metric,
	printHttpResults,
	printTable,
	runScenarioMatrix,
	suiteArgs,
	task,
	type TaskMetrics,
	toScenarioEntries,
} from "benchkit";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { drainQueryTrace, type QueryTraceRecord } from "@/integrations/drizzle-orm/query-logger.logger";
import { clearRecommendationFeatureStats } from "@/repositories/users/discover/recommendation-census.reader";
import { discoverRefreshMetrics } from "@/services/users/discover/discover-refresh.metrics";
import { buildDiscoverFullView, loadDiscoverGlobalData } from "@/services/users/discover/discover-view.builder";
import { type QueryScope, queryTracingEnabled, runWithQueryScope } from "@/utils/http/query-scope.utils";
import { isRecord } from "@/utils/types/type.utils";

import { seedCatalog } from "./lib/seed.utils";
import { type ManagedServer, repoRoot, startBenchmarkServer } from "./lib/server.launcher";

export const meta = {
	description:
		"Per-statement SQLite trace of one discover request (spawned server vs in-process), plus an active/paused background split per endpoint",
};

const args = suiteArgs();
const PROFILE_ID = "profile-1";
const RESULT_ROOT = join(repoRoot, "benchmark-results", "discover-trace-3.5-3.7");
const stamp = new Date().toISOString().replaceAll(/[:.]/g, "-");

interface LoggedStatement extends QueryTraceRecord {
	time: number;
}

function assertTracing(): void {
	if (!queryTracingEnabled) throw new Error("[discover-trace] pass --query-trace-ms=0 to enable statement tracing");
}

function normalize(query: string): string {
	return query.replaceAll(/\s+/g, " ").trim().toLowerCase();
}

function sumMs(statements: ReadonlyArray<{ durationMs: number }>): number {
	return statements.reduce((sum, statement) => sum + statement.durationMs, 0);
}

function parseJsonObject(text: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(text);
	if (!isRecord(parsed)) throw new Error("[discover-trace] expected a JSON object in an artifact");

	return parsed;
}

function readStrings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function readIds(value: unknown): string[] {
	const ids: string[] = [];
	if (!Array.isArray(value)) return ids;
	for (const row of value) {
		if (isRecord(row) && typeof row.id === "string") ids.push(row.id);
	}

	return ids;
}

function parseStatements(text: string): LoggedStatement[] {
	const statements: LoggedStatement[] = [];
	for (const line of text.split("\n")) {
		if (line.length === 0) continue;
		const value: unknown = JSON.parse(line);
		if (
			isRecord(value) &&
			typeof value.query === "string" &&
			typeof value.durationMs === "number" &&
			(value.scope === "request" || value.scope === "background")
		) {
			statements.push({
				query: value.query,
				durationMs: value.durationMs,
				scope: value.scope,
				params: [],
				time: typeof value.time === "number" ? value.time : 0,
			});
		}
	}

	return statements;
}

function discoverRequest(server: ManagedServer, traced: boolean): Request {
	return new Request(`${server.baseUrl}/v1/discover?limit=10`, {
		headers: {
			cookie: server.workerCookies[0] ?? "",
			"x-profile-id": server.profileIdFor(0),
			"x-forwarded-for": "10.9.0.7",
			...(traced ? { "cache-control": "no-cache" } : {}),
		},
	});
}

async function sendDiscover(server: ManagedServer, traced = false): Promise<{ ok: boolean; stale: boolean; ids: string[] }> {
	const response = await fetch(discoverRequest(server, traced));
	const body: unknown = await response.json();
	const data: unknown = typeof body === "object" && body !== null && "data" in body ? body.data : body;
	const recs: unknown = isRecord(data) ? data.recommendations : [];

	return { ok: response.ok, stale: response.headers.get("x-discover-stale") === "1", ids: readIds(recs) };
}

/** A first request builds the snapshot; the trace then measures a fresh, non-deduped read. */
async function warmSnapshot(server: ManagedServer): Promise<void> {
	await sendDiscover(server);
	for (let attempt = 0; attempt < 40; attempt++) {
		await Bun.sleep(500);
		if (!(await sendDiscover(server)).stale) return;
	}
	throw new Error("[discover-trace] discover snapshot stayed stale — worker refresh did not complete");
}

async function traceServer(server: ManagedServer, label: string, dir: string, tracePath: string, cold = false): Promise<LoggedStatement[]> {
	if (!cold) await warmSnapshot(server);
	// Warm-up and snapshot-refresh work went to the same sink; keep only the one request.
	await Bun.write(tracePath, "");
	const traced = await sendDiscover(server, true);
	if (!traced.ok) throw new Error(`[discover-trace] traced request failed for ${label}`);

	const text = await Bun.file(tracePath).text();
	const statements = parseStatements(text);
	await writeFile(join(dir, `${label}-statements.json`), JSON.stringify({ traced, statements }, null, 2));

	return statements;
}

function statementRows(
	statements: ReadonlyArray<Pick<LoggedStatement, "query" | "scope" | "durationMs">>,
): Array<[string, string, string]> {
	const grouped = new Map<string, { count: number; totalMs: number; scope: QueryScope }>();
	for (const statement of statements) {
		const key = normalize(statement.query).slice(0, 110);
		const entry = grouped.get(key) ?? { count: 0, totalMs: 0, scope: statement.scope };
		entry.count++;
		entry.totalMs += statement.durationMs;
		grouped.set(key, entry);
	}
	return [...grouped.entries()]
		.toSorted((left, right) => right[1].totalMs - left[1].totalMs)
		.slice(0, 20)
		.map(([sql, entry]) => [entry.scope, entry.count.toFixed(0), `${entry.totalMs.toFixed(3)} ms  ${sql}`]);
}

function endpointScenarios(server: ManagedServer) {
	const headers = (workerIndex: number) => ({
		cookie: server.workerCookies[workerIndex % server.workerCookies.length] ?? "",
		"x-profile-id": server.profileIdFor(workerIndex % server.workerCookies.length),
		"x-forwarded-for": "10.9.0.7",
		"cache-control": "no-cache",
	});
	const get = (path: string) => () => new Request(`${server.baseUrl}${path}`, { headers: headers(0) });

	return [
		{ name: "discover", builder: get("/v1/discover?limit=10") },
		{ name: "browse", builder: get("/v1/metadata?limit=24") },
		{ name: "movie detail", builder: get("/v1/metadata/meta-0000001") },
		{ name: "libraries", builder: get("/v1/libraries?limit=24") },
	];
}

async function measureSplit(label: string, server: ManagedServer): Promise<HttpScenarioResult[]> {
	const results = await runScenarioMatrix({
		suite: `discover-trace/${label}`,
		unit: "req/s",
		scenarios: toScenarioEntries(endpointScenarios(server), {}),
		concurrency: args.concurrency,
		warmupMs: args.warmupMs,
		durationMs: args.durationMs,
		latency: "both",
	});
	printHttpResults(results);

	return results;
}

task("discover-trace: in-process statements", async () => {
	assertTracing();
	await mkdir(RESULT_ROOT, { recursive: true });
	const dir = join(RESULT_ROOT, stamp);
	await mkdir(dir, { recursive: true });

	const traceFile = process.env.REELVAULT_BENCH_QUERY_TRACE_FILE;
	if (traceFile) await Bun.write(traceFile, "");
	databaseFactory.migrate();
	const client = databaseFactory.getClient();
	seedCatalog(databaseFactory.sqlite, {
		rows: args.rows,
		people: 3000,
		profile: { id: PROFILE_ID },
		history: { profileId: PROFILE_ID, everyNth: 20, duration: 1200 },
		repositoryExtras: true,
	});
	const now = new Date();
	await client.insert(schema.userRatings).values({
		id: `rating-${PROFILE_ID}`,
		profileId: PROFILE_ID,
		metadataId: "meta-0000002",
		rating: 1,
		createdAt: now,
		updatedAt: now,
	});
	discoverRefreshMetrics.reset();
	clearRecommendationFeatureStats();

	const globals = await loadDiscoverGlobalData();
	drainQueryTrace();
	const view = await runWithQueryScope("request", () => buildDiscoverFullView(PROFILE_ID, globals));
	const statements = drainQueryTrace();
	const ids = view.recommendations.map((row) => row.id);
	await writeFile(join(dir, "in-process-statements.json"), JSON.stringify({ statements, ids }, null, 2));
	printTable(
		`In-process discover build (${args.rows} rows) — ${statements.length} statements, ${sumMs(statements).toFixed(3)} ms`,
		["scope", "count", "statement (total ms)"],
		statementRows(statements),
	);

	return {
		ok: true,
		data: {
			statementCount: statements.length,
			totalMs: sumMs(statements),
			ids,
			metrics: {
				"discover build statements": metric(statements.length, false),
				"discover build total ms": metric(sumMs(statements), false),
			},
		},
	};
});

task("discover-trace: http statements", async () => {
	assertTracing();
	const dir = join(RESULT_ROOT, stamp);
	await mkdir(dir, { recursive: true });

	const traces: Record<string, LoggedStatement[]> = {};
	for (const [label, pauseBackground] of [
		["active", false],
		["paused", true],
	] as const) {
		const server = await startBenchmarkServer({
			seedRows: args.rows,
			workerCount: 10,
			pauseBackground,
			queryTraceFile: join(dir, `${label}-statements.jsonl`),
		});
		try {
			const tracePath = join(dir, `${label}-statements.jsonl`);
			traces[`cold-${label}`] = await traceServer(server, `cold-${label}`, dir, tracePath, true);
			traces[label] = await traceServer(server, label, dir, tracePath);
		} finally {
			await server.stop();
		}
	}

	const active = traces.active ?? [];
	const paused = traces.paused ?? [];
	const activeById = new Map(active.map((s) => [normalize(s.query), s]));
	const pausedById = new Set(paused.map((s) => normalize(s.query)));
	const activeOnly = [...activeById.values()].filter((s) => !pausedById.has(normalize(s.query)));
	const inProcessRaw = parseJsonObject(await Bun.file(join(dir, "in-process-statements.json")).text());
	const inProcessStatements: QueryTraceRecord[] = [];
	for (const value of Array.isArray(inProcessRaw.statements) ? inProcessRaw.statements : []) {
		if (
			isRecord(value) &&
			typeof value.query === "string" &&
			typeof value.durationMs === "number" &&
			(value.scope === "request" || value.scope === "background")
		) {
			inProcessStatements.push({ query: value.query, durationMs: value.durationMs, scope: value.scope, params: [] });
		}
	}
	const inProcessIds = readStrings(inProcessRaw.ids);
	const inProcessSql = new Set(inProcessStatements.map((s) => normalize(s.query)));
	const coldActive = traces["cold-active"] ?? [];
	const coldPaused = traces["cold-paused"] ?? [];
	const httpOnly = [...new Set([...active, ...coldActive].map((s) => normalize(s.query)))].filter((sql) => !inProcessSql.has(sql));

	const httpRaw = parseJsonObject(await Bun.file(join(dir, "active-statements.json")).text());
	const coldRaw = parseJsonObject(await Bun.file(join(dir, "cold-active-statements.json")).text());
	const httpTraced = isRecord(httpRaw.traced) ? httpRaw.traced : {};
	const coldTraced = isRecord(coldRaw.traced) ? coldRaw.traced : {};
	const summary = {
		rows: args.rows,
		inProcess: { count: inProcessStatements.length, totalMs: sumMs(inProcessStatements), ids: inProcessIds },
		http: {
			ids: readStrings(httpTraced.ids),
			warm: {
				active: { count: active.length, totalMs: sumMs(active), requestMs: sumMs(active.filter((s) => s.scope === "request")) },
				paused: { count: paused.length, totalMs: sumMs(paused), requestMs: sumMs(paused.filter((s) => s.scope === "request")) },
				activeOnly: { count: activeOnly.length, totalMs: sumMs(activeOnly), sql: activeOnly.map((s) => normalize(s.query).slice(0, 140)) },
			},
			cold: {
				stale: coldTraced.stale === true,
				ids: readStrings(coldTraced.ids),
				active: { count: coldActive.length, totalMs: sumMs(coldActive) },
				paused: { count: coldPaused.length, totalMs: sumMs(coldPaused) },
				requestMs: sumMs([...coldActive, ...coldPaused].filter((s) => s.scope === "request")),
				backgroundMs: sumMs([...coldActive, ...coldPaused].filter((s) => s.scope === "background")),
			},
		},
		httpOnlySql: httpOnly,
		artifacts: dir,
	};
	await writeFile(join(dir, "trace-summary.json"), JSON.stringify(summary, null, 2));
	console.log(
		`[discover-trace] artifacts written to ${dir}; active ${active.length} statements / ${sumMs(active).toFixed(3)} ms, paused ${paused.length} / ${sumMs(paused).toFixed(3)} ms`,
	);

	return {
		ok: true,
		data: {
			summary,
			metrics: {
				"http active statements": metric(active.length, false),
				"http active request ms": metric(sumMs(active.filter((statement) => statement.scope === "request")), false),
				"http paused statements": metric(paused.length, false),
				"http-only statements": metric(httpOnly.length, false),
			},
		},
	};
});

task("discover-trace: idle background statements", async () => {
	assertTracing();
	const dir = join(RESULT_ROOT, stamp);
	await mkdir(dir, { recursive: true });
	const tracePath = join(dir, "idle-statements.jsonl");
	const server = await startBenchmarkServer({ seedRows: args.rows, workerCount: 10, queryTraceFile: tracePath });
	try {
		await warmSnapshot(server);
		await Bun.sleep(12_000);
		await Bun.write(tracePath, "");
		await Bun.sleep(args.durationMs);
		const text = await Bun.file(tracePath).text();
		const statements = parseStatements(text);
		await writeFile(join(dir, "idle-statements.json"), JSON.stringify({ statements }, null, 2));
		printTable(
			`Idle background statements over ${args.durationMs} ms (${statements.length} statements, ${sumMs(statements).toFixed(3)} ms)`,
			["count", "total ms", "statement"],
			statementRows(statements),
		);

		return {
			ok: true,
			data: {
				statements,
				metrics: {
					"idle statements": metric(statements.length, false),
					"idle total ms": metric(sumMs(statements), false),
				},
			},
		};
	} finally {
		await server.stop();
	}
});

task("discover-trace: request/background split", async () => {
	const dir = join(RESULT_ROOT, stamp);
	await mkdir(dir, { recursive: true });
	const splits: Record<string, HttpScenarioResult[]> = {};
	for (const [label, pauseBackground] of [
		["active", false],
		["paused", true],
	] as const) {
		const server = await startBenchmarkServer({ seedRows: args.rows, workerCount: 10, pauseBackground });
		try {
			await warmSnapshot(server);
			// The first visit refreshes every active profile's snapshot. Let that
			// one-off wave finish so the measured split is steady-state work.
			await Bun.sleep(12_000);
			splits[label] = await measureSplit(label, server);
		} finally {
			await server.stop();
		}
	}
	await writeFile(join(dir, "split-results.json"), JSON.stringify(splits, null, 2));

	const rows = (splits.active ?? []).map((active) => {
		const paused = (splits.paused ?? []).find((entry) => entry.name === active.name);
		return [
			active.name,
			`${active.requestsPerSecond.toFixed(0)} → ${paused?.requestsPerSecond.toFixed(0) ?? "?"}`,
			`${active.stats.p50Ms.toFixed(2)} → ${paused?.stats.p50Ms.toFixed(2) ?? "?"}`,
			`${active.stats.p95Ms.toFixed(2)} → ${paused?.stats.p95Ms.toFixed(2) ?? "?"}`,
		];
	});
	printTable("Background on → paused (req/s, p50 ms, p95 ms)", ["scenario", "req/s", "p50 ms", "p95 ms"], rows);

	const metrics: TaskMetrics = {};
	for (const active of splits.active ?? []) {
		const paused = (splits.paused ?? []).find((entry) => entry.name === active.name);
		metrics[`${active.name} req/s (background on)`] = metric(active.requestsPerSecond, true);
		metrics[`${active.name} p95 ms (background on)`] = metric(active.stats.p95Ms, false);
		if (paused) {
			metrics[`${active.name} req/s (background paused)`] = metric(paused.requestsPerSecond, true);
			metrics[`${active.name} p95 ms (background paused)`] = metric(paused.stats.p95Ms, false);
		}
	}

	return { ok: true, data: { splits, metrics } };
});
