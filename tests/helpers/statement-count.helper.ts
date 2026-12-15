import type { Database } from "bun:sqlite";
import { spyOn } from "bun:test";

/** Runs one operation against a fresh statement log of the raw SQLite handle. */
export async function countStatements<T>(sqlite: Database, run: () => Promise<T>): Promise<{ result: T; statements: string[] }> {
	const query = sqlite.query.bind(sqlite);
	const statements: string[] = [];
	const spy = spyOn(sqlite, "query").mockImplementation((sql: string) => {
		statements.push(sql);

		return query(sql);
	});
	try {
		return { result: await run(), statements };
	} finally {
		spy.mockRestore();
	}
}
