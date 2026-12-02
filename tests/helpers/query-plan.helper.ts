interface ExplainDatabase {
	query(sql: string): { all(...params: string[]): unknown[] };
}

/** Flattens `EXPLAIN QUERY PLAN` detail rows into one string for assertions. */
export function explainQueryPlan(database: ExplainDatabase, sql: string, params: readonly unknown[] = []): string {
	return database
		.query(`EXPLAIN QUERY PLAN ${sql}`)
		.all(...params.map(String))
		.map((row) => String((row as { detail: unknown }).detail))
		.join(" ");
}
