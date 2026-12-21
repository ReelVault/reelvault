import { describe, expect, test } from "bun:test";

import { readTestCases, scanTestFile } from "./test-quality.script";

describe("test quality gate: tabular cases", () => {
	test("reads a literal-table .each case at its title line with the callback body", () => {
		const source = [
			"test.each([",
			"\t{ value: 1 },",
			"\t{ value: 2 },",
			'])("value %i is positive", ({ value }) => {',
			"\texpect(value).toBe(1);",
			"});",
		].join("\n");

		const cases = readTestCases(source);

		expect(cases.map(({ title, line }) => ({ title, line }))).toEqual([{ title: "value %i is positive", line: 4 }]);
		expect(cases[0]?.body).toContain("expect(value).toBe(1);");
	});

	test("reads an identifier-table .each case with an expression callback body", () => {
		const source = ["const cases = [{ value: 1 }];", 'test.each(cases)("value is one", () => expect(cases).toHaveLength(1));'].join("\n");

		const cases = readTestCases(source);

		expect(cases.map(({ title, line }) => ({ title, line }))).toEqual([{ title: "value is one", line: 2 }]);
		expect(cases[0]?.body.trim()).toBe("expect(cases).toHaveLength(1)");
	});

	test("reads plain test cases in source order alongside .each cases", () => {
		const source = [
			'test("plain case names its outcome", () => {',
			"\texpect(1 + 1).toBe(2);",
			"});",
			'test.each([1])("tabular case names its outcome", (value) => {',
			"\texpect(value).toBe(1);",
			"});",
		].join("\n");

		const cases = readTestCases(source);

		expect(cases.map(({ title }) => title)).toEqual(["plain case names its outcome", "tabular case names its outcome"]);
		expect(cases[0]?.body).toContain("expect(1 + 1).toBe(2);");
	});

	test("names a banned word in a .each title", () => {
		const bannedTitle = ["value", "should", "be", "positive"].join(" ");
		const source = [`test.each([1])("${bannedTitle}", (value) => {`, "\texpect(value).toBe(1);", "});"].join("\n");

		expect(scanTestFile("example.test.ts", source)).toEqual([
			{
				file: "example.test.ts:1",
				problem: 'the title "value should be positive" says works, handles or should — name the condition and the outcome',
			},
		]);
	});

	test("names an existence-only assertion in an expression .each callback", () => {
		const matcher = "toBeDefined";
		const runner = "test";
		const source = `${runner}.each([1])("value exists", (value) => expect(value).${matcher}());`;

		expect(scanTestFile("example.test.ts", source)).toEqual([
			{ file: "example.test.ts:1", problem: 'test case "value exists" only asserts that something exists' },
		]);
	});
});

describe("test quality gate: dynamic titles", () => {
	test("reads a loop-generated case with an identifier title and its callback body", () => {
		const source = [
			"for (const row of CASES) {",
			"\ttest(row.title, () => {",
			"\t\texpect(row.actual).toBe(row.expected);",
			"\t});",
			"}",
		].join("\n");

		const cases = readTestCases(source);

		expect(cases.map(({ title, line }) => ({ title, line }))).toEqual([{ title: "row.title", line: 2 }]);
		expect(cases[0]?.dynamicTitle).toBeTrue();
		expect(cases[0]?.body).toContain("expect(row.actual).toBe(row.expected);");
	});

	test("names an existence-only assertion under a dynamic title", () => {
		const source = ["for (const row of CASES) {", "\ttest(row.title, () => {", "\t\texpect(row.actual).toBeDefined();", "\t});", "}"].join(
			"\n",
		);

		expect(scanTestFile("example.test.ts", source)).toEqual([
			{ file: "example.test.ts:2", problem: 'test case "row.title" only asserts that something exists' },
		]);
	});

	test("ignores a method call named test outside a test registration", () => {
		const source = [
			"async function failureCode(id: string) {",
			"\treturn await backupTargetsService.test(id, new AbortController().signal);",
			"}",
			"for (const row of CASES) {",
			"\ttest(row.title, () => {",
			"\t\texpect(row.actual).toBe(row.expected);",
			"\t});",
			"}",
		].join("\n");

		expect(scanTestFile("example.test.ts", source)).toEqual([]);
		expect(readTestCases(source)).toHaveLength(1);
	});

	test("ignores a method call named test with a literal title outside a test registration", () => {
		const source = [
			"async function failureCode(signal: AbortSignal) {",
			'\treturn await backupTargetsService.test("some-id", signal);',
			"}",
			'test("a real case names its outcome", () => {',
			"\texpect(1 + 1).toBe(2);",
			"});",
			"const probe = backupTargetsService.test.each([1]);",
			'probe("a method table case names its outcome", () => expect(1).toBe(1));',
		].join("\n");

		expect(readTestCases(source).map(({ title }) => title)).toEqual(["a real case names its outcome"]);
		expect(scanTestFile("example.test.ts", source)).toEqual([]);
	});

	test("passes a dynamic-title case whose assertion compares against its row", () => {
		const source = [
			"for (const row of CASES) {",
			"\ttest(row.title, () => {",
			"\t\texpect(row.actual).toBe(row.expected);",
			"\t});",
			"}",
		].join("\n");

		expect(scanTestFile("example.test.ts", source)).toEqual([]);
	});
});

describe("test quality gate: conditional assertions", () => {
	function conditionalFinding(title: string) {
		return [
			{
				file: "example.test.ts:4",
				problem: `an assertion of "${title}" sits inside an if, else, catch, try-with-catch or while block — it passes when the branch or loop body does not run or the failure is caught`,
			},
		];
	}

	test("names an assertion inside an if block as conditional", () => {
		const source = ['test("if case names its outcome", () => {', "\tif (cond) {", "\t\texpect(1).toBe(1);", "\t}", "});"].join("\n");

		expect(scanTestFile("example.test.ts", source)).toEqual(conditionalFinding("if case names its outcome"));
	});

	test("names an assertion inside a while loop as conditional", () => {
		const source = [
			'test("while case names its outcome", () => {',
			"\twhile (running) {",
			"\t\texpect(running).toBeTrue();",
			"\t}",
			"});",
		].join("\n");

		expect(scanTestFile("example.test.ts", source)).toEqual(conditionalFinding("while case names its outcome"));
	});
});
