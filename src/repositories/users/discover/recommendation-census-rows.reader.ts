import type { SQLQueryBindings } from "bun:sqlite";

import type { SQL } from "drizzle-orm";
import { SQLiteDialect } from "drizzle-orm/sqlite-core";

import type { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { createLoopYielder } from "@/utils/async/event-loop.utils";

/** Work between event-loop hand-backs inside a chunked census pass, so a large catalog cannot hold the loop (the retention prune's slice). */
export const CENSUS_SLICE_MS = 2;

/** Runs `step` over every row, handing the loop back once a slice of work is spent so a long census pass cannot starve requests. */
export async function forEachRowYielding<T>(rows: Iterable<T>, step: (row: T) => void): Promise<void> {
	const yieldLoop = createLoopYielder(CENSUS_SLICE_MS, { checkEvery: 100, primitive: "turn" });
	for (const row of rows) {
		step(row);
		const handedBack = yieldLoop();
		if (handedBack) await handedBack;
	}
}

export const sqliteDialect = new SQLiteDialect();

/** Narrows dialect parameters to BunSQLite bindings; census statements only ever bind job names. */
function toSqlBindings(params: readonly unknown[]): SQLQueryBindings[] {
	const bindings: SQLQueryBindings[] = [];
	for (const param of params) {
		if (typeof param === "string" || typeof param === "number") {
			bindings.push(param);
			continue;
		}
		if (typeof param === "bigint" || typeof param === "boolean" || param === null) {
			bindings.push(param);
			continue;
		}
		throw new TypeError(`Unsupported census query parameter of type ${typeof param}`);
	}

	return bindings;
}

/**
 * Streams one schema-bound statement row by row through the raw SQLite cursor
 * instead of materializing the whole branch with `.all()` first (the crew
 * credits scan alone is ~489k rows); identifiers and parameters still come
 * from the schema-bound `sql` template, converted by the dialect.
 */
export function* iterateRows<T>(client: RecommendationClient, query: SQL): Generator<T> {
	const { sql: text, params } = sqliteDialect.sqlToQuery(query);

	yield* client.$client.prepare<T, SQLQueryBindings[]>(text).iterate(...toSqlBindings(params));
}

export type RecommendationClient = ReturnType<typeof databaseFactory.getClient>;
