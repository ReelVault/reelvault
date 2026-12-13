import { describe, expect, spyOn, test } from "bun:test";
import { compileOnlyFilter, runDiscovery, type SuiteFile, selectSuites } from "./bench.runner";

describe("compileOnlyFilter", () => {
	test("returns undefined without a pattern", () => {
		expect(compileOnlyFilter(undefined)).toBeUndefined();
		expect(compileOnlyFilter("")).toBeUndefined();
	});

	test("matches unit names case-insensitively", () => {
		const re = compileOnlyFilter("MARK-READ");
		expect(re?.test("write: mark-read burst")).toBe(true);
		expect(re?.test("write: endpoints")).toBe(false);
	});

	test("rejects invalid regex patterns", () => {
		expect(() => compileOnlyFilter("(")).toThrow(SyntaxError);
	});
});

describe("selectSuites", () => {
	const suites: SuiteFile[] = ["auth", "database", "http"].map((stem) => ({ stem, path: `/bench/${stem}.bench.ts`, description: "" }));

	test("runs the named suites in the order given, each once", () => {
		const { selected, unknown } = selectSuites(suites, ["http", "auth", "http"]);

		expect(selected.map((suite) => suite.stem)).toEqual(["http", "auth"]);
		expect(unknown).toEqual([]);
	});

	test("expands all to every suite and reports the names it does not know", () => {
		const { selected, unknown } = selectSuites(suites, ["all", "nope"]);

		expect(selected.map((suite) => suite.stem)).toEqual(["auth", "database", "http"]);
		expect(unknown).toEqual(["nope"]);
	});
});

describe("runDiscovery help handling", () => {
	test("exits non-zero when help came from an unknown flag", async () => {
		const log = spyOn(console, "log").mockImplementation(() => undefined);
		const previousExitCode = process.exitCode ?? 0;
		try {
			process.exitCode = 0;
			await runDiscovery({ files: [], command: "benchmark", targets: ["http"], help: true, helpError: true });
			expect(process.exitCode).toBe(1);
		} finally {
			process.exitCode = previousExitCode;
			log.mockRestore();
		}
	});

	test("exits zero for an explicit help request", async () => {
		const log = spyOn(console, "log").mockImplementation(() => undefined);
		const previousExitCode = process.exitCode ?? 0;
		try {
			process.exitCode = 0;
			await runDiscovery({ files: [], command: "benchmark", targets: ["http"], help: true });
			expect(process.exitCode).toBe(0);
		} finally {
			process.exitCode = previousExitCode;
			log.mockRestore();
		}
	});
});
