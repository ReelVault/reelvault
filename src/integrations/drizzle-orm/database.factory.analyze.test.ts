import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { DatabaseFactory } from "./database.factory";

function pragmaValue(factory: DatabaseFactory, name: string): number {
	const row = factory.sqlite.query(`PRAGMA ${name}`).get() as Record<string, unknown> | null;
	const value = row ? Object.values(row)[0] : undefined;

	return typeof value === "number" ? value : Number(value);
}

function statRowCount(factory: DatabaseFactory): number {
	const row = factory.sqlite.query("SELECT count(*) AS count FROM sqlite_stat1").get() as Record<string, unknown> | null;

	return Number(row?.count);
}

test("first boot analyzes with a 1000-row sample and leaves the limit reset", () => {
	const root = mkdtempSync(join(tmpdir(), "rv-first-boot-analyze-"));
	const factory = new DatabaseFactory(join(root, "test.sqlite"));
	try {
		const sqlite = factory.sqlite;
		const originalRun = sqlite.run.bind(sqlite);
		const runs = stubMethod(sqlite, "run", (sql: string) => originalRun(sql));
		try {
			factory.migrate();
		} finally {
			runs.restore();
		}

		const sql = runs.calls.map(([statement]) => String(statement));
		expect(sql.filter((statement) => statement === "PRAGMA analysis_limit = 1000")).toEqual(["PRAGMA analysis_limit = 1000"]);
		expect(sql.filter((statement) => statement === "ANALYZE")).toEqual(["ANALYZE"]);
		expect(sql.filter((statement) => statement === "PRAGMA analysis_limit = 0")).toEqual(["PRAGMA analysis_limit = 0"]);
		expect(pragmaValue(factory, "analysis_limit")).toBe(0);
		expect(statRowCount(factory)).toBe(22);
	} finally {
		factory.shutdown();
		removeTreeSync(root);
	}
});
