import { describe, expect, test } from "bun:test";
import { scanFileForHostResources } from "./config-guard.script";

// The fixture sources are assembled from pieces so this file never itself
// matches the patterns it feeds the scanner.
const IMP = "import";
const FROM_OS = 'from "node:os"';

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

	test("reports a whole-module import of the os module", () => {
		const source = `${IMP} os ${FROM_OS};`;

		expect(scanFileForHostResources("fixture.ts", source)).toEqual([
			{ file: "fixture.ts:1", problem: "host resource read (the whole os module)" },
		]);
	});
});
