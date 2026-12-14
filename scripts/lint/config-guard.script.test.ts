import { describe, expect, test } from "bun:test";
import { scanFileForExcludedLiterals, scanFileForHostResources } from "./config-guard.script";

// The fixture sources are assembled from pieces so this file never itself
// matches the patterns it feeds the scanner.
const IMP = "import";
const FROM_OS = 'from "node:os"';
const BACKTICK = "`";
const EXCLUDED = "excluded";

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
