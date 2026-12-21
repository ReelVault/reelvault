import { describe, expect, test } from "bun:test";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { explainQueryPlan } from "../../../tests/helpers/query-plan.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { subtitlesRepository } from "./subtitles.repository";

const db = useTestDatabase();

describe("subtitles default sort plan", () => {
	/**
	 * Pins the serving index for the default subtitle list order: `createdAt`
	 * ascending, then the `id` tiebreaker the page reader appends. The SQL is
	 * captured from the statement the repository actually prepares.
	 * Mutation: dropping `subtitles_created_id_idx` from the migration (or
	 * reordering its columns) brings back `USE TEMP B-TREE FOR ORDER BY` and
	 * this test fails.
	 */
	test("serves the default page from the index instead of a temp B-tree", async () => {
		const sqlite = db.sqlite();
		const nativeQuery = sqlite.query.bind(sqlite);
		const statements: string[] = [];
		const stub = stubMethod(sqlite, "query", (sql: string) => {
			statements.push(sql);
			return nativeQuery(sql);
		});

		try {
			await subtitlesRepository.findPage({ page: 1, limit: 24 });
		} finally {
			stub.restore();
		}

		const pageSql = statements.find((sql) => sql.includes('from "subtitles"') && sql.includes("order by"));
		if (!pageSql) throw new Error(`The default subtitle page query was not captured:\n${statements.join("\n")}`);

		const plan = explainQueryPlan(sqlite, pageSql, [24]);

		expect(plan).toContain("USING INDEX subtitles_created_id_idx");
		expect(plan).not.toContain("TEMP B-TREE");
	});
});
