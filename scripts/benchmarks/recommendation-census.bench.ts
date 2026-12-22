/**
 * Recommendation census on an EXTERNAL real catalog copy, with pinned plans.
 *
 *   RV_SEARCH_DB=/path/to/reelvault.sqlite bun run benchmark recommendation-census
 *
 * The database is opened read-only. The census cache is redirected to a fresh
 * temporary directory so every iteration is a cold census and the catalog copy
 * is never written to. The two large statements are checked against
 * `EXPLAIN QUERY PLAN`: the role-weight scan must ride the covering crew index
 * without a GROUP BY temp B-tree, each kept-job credit slice must ride the same
 * index without a temp B-tree, and both junctions of the keyword×genre
 * concentration must stream in one scan.
 * Pinned values cover the credit and keyword document frequencies and the
 * concentration of a real keyword on the catalog.
 */

import { Database, type SQLQueryBindings } from "bun:sqlite";
import { mock } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fmtMs, metric, printTable, suiteArgs, summarizeLatencies, task, type TaskMetrics } from "benchkit";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { relations } from "@/integrations/drizzle-orm/relations.schema";
import { recommendationCensusStore } from "@/repositories/users/discover/recommendation-census.store";
import type { RecommendationFeatureStats } from "@/utils/recommendation/recommendation-feature.utils";

export const meta = { optIn: true, description: "Cold recommendation census on a real catalog, with pinned query plans" };

const DIRECTOR_WEIGHT = 0.9253911385153994;
const PINNED_CREDIT_DF = 18;
const PINNED_PERSON = "0000fe51-95df-5fcd-a636-42c3521f4b8b";
const PINNED_KEYWORD = "01a01119-4254-76cb-899d-c60da54fec3d";
const PINNED_KEYWORD_DF = 666;
const PINNED_KEYWORD_CONCENTRATION = 0.15643139542406415;
const PINNED_KEYWORD_CONCENTRATION_COUNT = 12669;

/** One kept-job slice of the credit document-frequency stream in `readRecommendationFeatureStats`. */
const CREDIT_DF_SQL = "SELECT person_id, metadata_id FROM metadata_crew WHERE job = ? ORDER BY person_id ASC, metadata_id ASC";

function assertResults(weights: ReadonlyMap<string, number>, stats: RecommendationFeatureStats): string {
	if (weights.size !== 28 || weights.get("Director") !== DIRECTOR_WEIGHT) {
		throw new Error(`role weights changed: ${weights.size} jobs, Director ${String(weights.get("Director"))}`);
	}

	const { documentFrequency, keywordConcentration } = stats;
	if (keywordConcentration === undefined) throw new Error("keyword concentration is missing");
	if (documentFrequency.get(`credit\u0000${PINNED_PERSON}`) !== PINNED_CREDIT_DF) {
		throw new Error(`credit document frequency changed for ${PINNED_PERSON}`);
	}
	if (documentFrequency.get(`keyword\u0000${PINNED_KEYWORD}`) !== PINNED_KEYWORD_DF) {
		throw new Error(`keyword document frequency changed for ${PINNED_KEYWORD}`);
	}
	if (keywordConcentration.size !== PINNED_KEYWORD_CONCENTRATION_COUNT) {
		throw new Error(`keyword concentration keys changed: ${keywordConcentration.size}`);
	}
	const concentration = keywordConcentration.get(`keyword\u0000${PINNED_KEYWORD}`);
	// The entropy sum runs in scan order; the SQL reference differs in its last bit.
	if (concentration === undefined || Math.abs(concentration - PINNED_KEYWORD_CONCENTRATION) > 1e-12) {
		throw new Error(`keyword concentration changed for ${PINNED_KEYWORD}: ${String(concentration)}`);
	}

	return JSON.stringify([...weights.keys()]);
}

function planOf(sqlite: Database, sql: string, params: SQLQueryBindings[] = []): string[] {
	const rows = sqlite.query<{ detail: string }, SQLQueryBindings[]>(`EXPLAIN QUERY PLAN ${sql}`).all(...params);

	return rows.map((row) => row.detail.trim());
}

function assertPlans(sqlite: Database): void {
	const rolePlan = planOf(sqlite, "SELECT job, metadata_id FROM metadata_crew ORDER BY job ASC, person_id ASC, metadata_id ASC");
	if (!rolePlan.includes("SCAN metadata_crew USING COVERING INDEX metadata_crew_job_person_metadata_idx")) {
		throw new Error("role weights no longer scan the covering crew index");
	}
	if (rolePlan.some((line) => line.includes("TEMP B-TREE"))) {
		throw new Error(`role weights gained a temp B-tree: ${rolePlan.join(" | ")}`);
	}

	const creditPlan = planOf(sqlite, CREDIT_DF_SQL, ["Director"]);
	if (!creditPlan.some((line) => line.includes("SEARCH metadata_crew USING COVERING INDEX metadata_crew_job_person_metadata_idx"))) {
		throw new Error(`credit document frequency no longer rides the covering crew index: ${creditPlan.join(" | ")}`);
	}
	if (creditPlan.some((line) => line.includes("TEMP B-TREE"))) {
		throw new Error(`credit document frequency gained a temp B-tree: ${creditPlan.join(" | ")}`);
	}

	// The concentration census streams both junctions and counts pairs in memory;
	// either query gaining a temp B-tree or a per-row seek would cost the win.
	for (const sql of ["SELECT metadata_id, genre_id FROM metadata_genres", "SELECT metadata_id, keyword_id FROM metadata_keywords"]) {
		const junctionPlan = planOf(sqlite, sql);
		if (junctionPlan.some((line) => line.includes("TEMP B-TREE") || line.includes("SEARCH"))) {
			throw new Error(`junction stream no longer scans once: ${sql} -> ${junctionPlan.join(" | ")}`);
		}
	}
}

const args = suiteArgs();
const dbPath = process.env.RV_SEARCH_DB;

if (dbPath) {
	task("recommendation census: real catalog, pinned plans", async () => {
		const sqlite = new Database(dbPath, { readonly: true });
		const cacheDir = mkdtempSync(join(tmpdir(), "rv-recommendation-census-"));
		recommendationCensusStore.setDirectory(() => cacheDir);
		const client = drizzle({ client: sqlite, relations });
		await mock.module("@/integrations/drizzle-orm/database.factory", () => ({ databaseFactory: { getClient: () => client } }));
		const reader = await import("@/repositories/users/discover/recommendation-census.reader");

		try {
			const weights = reader.findCrewRoleWeights();
			const stats = reader.findRecommendationFeatureStats();
			assertResults(weights, stats);
			assertPlans(sqlite);

			const timings: Array<[string, string, string, string]> = [];
			const metrics: TaskMetrics = {};
			for (const [name, read] of [
				["role weights", () => reader.findCrewRoleWeights()],
				["full census", () => reader.findRecommendationFeatureStats()],
			] as const) {
				const rows: number[] = [];
				for (let index = 0; index <= args.iterations; index += 1) {
					reader.clearRecommendationFeatureStats();
					const startedAt = performance.now();
					read();
					if (index > 0) rows.push(performance.now() - startedAt);
				}
				const summary = summarizeLatencies(rows);
				timings.push([name, fmtMs(rows[0] ?? 0), fmtMs(summary.p50Ms), fmtMs(summary.p95Ms)]);
				metrics[`${name} p50 ms`] = metric(summary.p50Ms, false);
				metrics[`${name} p95 ms`] = metric(summary.p95Ms, false);
			}

			printTable(`Recommendation census on real catalog (${dbPath})`, ["case", "first", "p50", "p95"], timings);
			return { ok: true, data: { iterations: args.iterations, cases: timings.length, metrics } };
		} finally {
			mock.restore();
			sqlite.close();
			rmSync(cacheDir, { recursive: true, force: true });
		}
	});
} else {
	console.log("[recommendation-census] skipped — set RV_SEARCH_DB=/path/to/real/reelvault.sqlite");
}
