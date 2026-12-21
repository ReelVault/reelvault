import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { compileOnlyFilter, loadCompareBaseline, runDiscovery, selectSuites, type SuiteFile } from "./bench.runner";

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

describe("loadCompareBaseline", () => {
	test("returns undefined when the run compares against no baseline", async () => {
		await expect(loadCompareBaseline(undefined)).resolves.toBeUndefined();
	});

	test("reads a baseline file written in the benchkit baseline schema", async () => {
		const root = mkdtempSync(join(tmpdir(), "benchkit-baseline-load-"));
		try {
			const path = join(root, "baseline.json");
			writeFileSync(path, `${JSON.stringify({ schema: "benchkit-baseline/v1", generatedAt: "2026-01-01T00:00:00.000Z", entries: [] })}\n`);

			await expect(loadCompareBaseline(path)).resolves.toEqual({
				schema: "benchkit-baseline/v1",
				generatedAt: "2026-01-01T00:00:00.000Z",
				entries: [],
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("refuses a missing baseline file", async () => {
		const root = mkdtempSync(join(tmpdir(), "benchkit-baseline-missing-"));
		try {
			await expect(loadCompareBaseline(join(root, "missing.json"))).rejects.toThrow("ENOENT");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("refuses a baseline file with the wrong shape", async () => {
		const root = mkdtempSync(join(tmpdir(), "benchkit-baseline-shape-"));
		try {
			const path = join(root, "baseline.json");
			writeFileSync(path, `${JSON.stringify({ schema: "something-else", entries: [] })}\n`);

			await expect(loadCompareBaseline(path)).rejects.toThrow("Invalid baseline file");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("runDiscovery comparison baseline", () => {
	test("refuses a run with a missing comparison baseline before any suite executes", async () => {
		const root = mkdtempSync(join(tmpdir(), "benchkit-baseline-order-"));
		const log = spyOn(console, "log").mockImplementation(() => undefined);
		const error = spyOn(console, "error").mockImplementation(() => undefined);
		const previousExitCode = process.exitCode ?? 0;
		try {
			const markerPath = join(root, "ran.txt");
			const registryPath = join(import.meta.dir, "bench.registry.ts");
			const relativeRegistry = relative(root, registryPath);
			const registryImport = relativeRegistry.startsWith(".") ? relativeRegistry : `./${relativeRegistry}`;
			const suitePath = join(root, "probe.bench.ts");
			writeFileSync(
				suitePath,
				[
					`import { task } from ${JSON.stringify(registryImport)};`,
					`export const meta = { description: "probe suite" };`,
					`task("probe: run", async () => { await Bun.write(${JSON.stringify(markerPath)}, "ran"); });`,
					"",
				].join("\n"),
			);
			process.exitCode = 0;

			await runDiscovery({
				files: [suitePath],
				command: "benchmark",
				targets: ["probe"],
				compareBaseline: join(root, "missing-baseline.json"),
			});

			expect(process.exitCode).toBe(1);
			expect(existsSync(markerPath)).toBe(false);
		} finally {
			process.exitCode = previousExitCode;
			log.mockRestore();
			error.mockRestore();
			rmSync(root, { recursive: true, force: true });
		}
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
