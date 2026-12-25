import type { Database } from "bun:sqlite";
import { spyOn } from "bun:test";

import { clearCountCache } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";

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

/** Statement log for a paginated read whose page COUNT cache is cleared so the count itself runs. */
export async function countPageStatements<T>(sqlite: Database, run: () => Promise<T>): Promise<{ result: T; statements: string[] }> {
	clearCountCache();

	return await countStatements(sqlite, run);
}

/** The statements that touch the media_files table. */
export function mediaFileStatements(statements: string[]): string[] {
	return statements.filter((statement) => statement.includes("media_files"));
}
