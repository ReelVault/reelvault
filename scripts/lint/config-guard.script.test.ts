import { describe, expect, test } from "bun:test";

import { scanFileForExcludedLiterals, scanFileForHostResources, scanFileForRawSqlInterpolation } from "./config-guard.script";

// The fixture sources are assembled from pieces so this file never itself
// matches the patterns it feeds the scanner.
const IMP = "import";
const FROM_OS = 'from "node:os"';
const BACKTICK = "`";
const EXCLUDED = "excluded";
const DOLLAR = "$";
const BRACE = "{";
const idInterpolation = `${DOLLAR}${BRACE}id}`;
const statusInterpolation = `${DOLLAR}${BRACE}status}`;
const timeoutInterpolation = `${DOLLAR}${BRACE}timeout}`;

describe("config guard host resource scan", () => {
	test("reports a host resource read from a named import wrapped across lines at the import line", () => {
		const source = ["const before = 1;", `${IMP} {`, "\tcpus,", `} ${FROM_OS};`].join("\n");

		expect(scanFileForHostResources("fixture.ts", source)).toEqual([{ file: "fixture.ts:2", problem: "host resource read (cpus)" }]);
	});

	test("allows a wrapped named import that only brings in a plain path helper", () => {
		const source = [`${IMP} {`, "\ttmpdir,", `} ${FROM_OS};`].join("\n");

		expect(scanFileForHostResources("fixture.ts", source)).toEqual([]);
	});

	test("still reports a host resource read from a single-line named import", () => {
		const source = `${IMP} { totalmem as memory } ${FROM_OS};`;

		expect(scanFileForHostResources("fixture.ts", source)).toEqual([{ file: "fixture.ts:1", problem: "host resource read (totalmem)" }]);
	});

	test("reports a literal excluded column reference in a template at its line", () => {
		const source = ["const before = 1;", `const upsert = sql${BACKTICK}set value = ${EXCLUDED}.value${BACKTICK};`].join("\n");

		expect(scanFileForExcludedLiterals("fixture.ts", source)).toEqual([
			{
				file: "fixture.ts:2",
				problem: `literal ${EXCLUDED} column reference (${EXCLUDED}.value) — build it from the schema with excludedColumn()`,
			},
		]);
	});

	test("allows an excluded reference built from the schema column identifier", () => {
		const source = [
			"const upsert = sql",
			BACKTICK,
			"set value = ",
			EXCLUDED,
			".",
			"$",
			"{sql.identifier(column.name)}",
			BACKTICK,
			";",
		].join("");

		expect(scanFileForExcludedLiterals("fixture.ts", source)).toEqual([]);
	});

	test("allows a plain variable named excluded outside a template", () => {
		const source = `const kept = ${EXCLUDED}.length;`;

		expect(scanFileForExcludedLiterals("fixture.ts", source)).toEqual([]);
	});

	test("reports a whole-module import of the os module", () => {
		const source = `${IMP} os ${FROM_OS};`;

		expect(scanFileForHostResources("fixture.ts", source)).toEqual([
			{ file: "fixture.ts:1", problem: "host resource read (the whole os module)" },
		]);
	});
});

describe("config guard raw SQL interpolation scan", () => {
	test("reports a raw connection SQL template call at its line", () => {
		const source = ["const before = 1;", `db.run(${BACKTICK}DELETE FROM t WHERE id = ${idInterpolation}${BACKTICK});`].join("\n");

		expect(scanFileForRawSqlInterpolation("src/repositories/example.ts", source)).toEqual([
			{
				file: "src/repositories/example.ts:2",
				problem: "raw SQL template call — use the Drizzle query builder/sql tag or a bound ? parameter",
			},
		]);
	});

	test("allows a plain Map.get template outside raw SQL", () => {
		const source = `const value = map.get(${BACKTICK}key-${idInterpolation}${BACKTICK});`;

		expect(scanFileForRawSqlInterpolation("src/services/example.ts", source)).toEqual([]);
	});

	test("reports template interpolation inside sql.raw everywhere, including sanctioned SQL owners", () => {
		const source = `const clause = sql.raw(${BACKTICK}'${statusInterpolation}'${BACKTICK});`;

		expect(scanFileForRawSqlInterpolation("src/integrations/drizzle-orm/example.ts", source)).toEqual([
			{
				file: "src/integrations/drizzle-orm/example.ts:1",
				problem: "sql.raw template interpolation — pass a frozen constant or bound parameter instead",
			},
		]);
	});

	test("allows static sql.raw strings and the sanctioned low-level SQL owners", () => {
		expect(scanFileForRawSqlInterpolation("src/repositories/example.ts", 'const clause = sql.raw("literal");')).toEqual([]);
		expect(
			scanFileForRawSqlInterpolation(
				"src/integrations/drizzle-orm/example.ts",
				`db.run(${BACKTICK}PRAGMA busy_timeout = ${timeoutInterpolation}${BACKTICK});`,
			),
		).toEqual([]);
	});
});
