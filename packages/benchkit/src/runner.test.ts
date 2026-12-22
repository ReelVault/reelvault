import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { type BaselineFile, normalizeBaselineFile } from "./baseline.utils";
import {
	compileOnlyFilter,
	historyLines,
	loadCompareBaseline,
	mergeRepeatBaselines,
	renderMarkdownReport,
	runDiscovery,
	type RunnerJson,
	saveBaseline,
	selectSuites,
	type SuiteFile,
} from "./bench.runner";
import { collectEnvironment, type EnvironmentFingerprint } from "./environment.utils";
import { metric } from "./metrics.utils";

function artifactEnvironment(): EnvironmentFingerprint {
	return {
		platform: "linux",
		arch: "x64",
		kernelRelease: "6.10.0",
		cpuModel: "bench cpu",
		cpuCount: 4,
		totalMemoryBytes: 8 * 1024 ** 3,
		bunVersion: "1.5.0",
		loadAverage: [0, 0, 0],
	};
}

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

describe("mergeRepeatBaselines", () => {
	const run = (medianMs: number): BaselineFile => ({
		schema: "benchkit-baseline/v2",
		generatedAt: "x",
		entries: [
			{ kind: "bench", file: "db", name: "browse", samples: [medianMs, medianMs], p50Ms: medianMs },
			{ kind: "task", file: "http", name: "http: load", metrics: { "req/s": metric(medianMs * 100, true) } },
		],
	});

	test("merges A/B comparison variants across runs", () => {
		const run = (samples: number[]): BaselineFile => ({
			schema: "benchkit-baseline/v2",
			generatedAt: "x",
			entries: [{ kind: "compare", file: "db", name: "parse", equalOk: true, variants: { fast: samples } }],
		});
		const merged = mergeRepeatBaselines([run([10, 11]), run([9, 10])]);
		const comparison = merged.find((entry) => entry.kind === "compare");
		expect(comparison?.kind === "compare" ? comparison.variants.fast : undefined).toEqual([10, 11, 9, 10]);
	});

	test("keeps every run median and turns task values into samples", () => {
		const merged = mergeRepeatBaselines([run(10), run(12), run(11)]);
		const bench = merged.find((entry) => entry.kind === "bench");
		const task = merged.find((entry) => entry.kind === "task");
		expect(bench?.kind === "bench" ? bench.runMedians : undefined).toEqual([10, 12, 11]);
		expect(task?.kind === "task" ? task.metrics["req/s"]?.samples : undefined).toEqual([1000, 1200, 1100]);
		expect(task?.kind === "task" ? task.metrics["req/s"]?.value : undefined).toBe(1100);
	});
});

describe("Markdown report and history", () => {
	const artifact: RunnerJson = {
		schema: "benchkit/v1",
		generatedAt: "2026-01-01T00:00:00.000Z",
		environment: {
			platform: "linux",
			arch: "x64",
			kernelRelease: "6.10.0",
			cpuModel: "bench cpu",
			cpuCount: 4,
			totalMemoryBytes: 8 * 1024 ** 3,
			bunVersion: "1.5.0",
			loadAverage: [0, 0, 0],
		},
		files: [
			{
				file: "db.bench.ts",
				description: "Database reads",
				results: [
					{ kind: "bench", name: "findPage", stats: { count: 10, meanMs: 2, p50Ms: 2, p95Ms: 3, p99Ms: 3, maxMs: 3 }, verdict: "faster" },
					{ kind: "task", name: "db: audit", ok: false },
				],
			},
		],
		comparison: {
			baseline: "baseline.json",
			missingInBaseline: 0,
			missingInCurrent: 1,
			units: [
				{
					file: "db",
					name: "findPage",
					verdict: "faster",
					deltaPercent: -10,
					samples: 10,
					ciLowPercent: -15,
					ciHighPercent: -4,
					mdePercent: 5,
				},
			],
		},
	};

	test("renders the verdict summary and every unit", () => {
		const markdown = renderMarkdownReport(artifact);
		expect(markdown).toContain("1 faster, 0 slower, 0 equivalent, 0 inconclusive");
		expect(markdown).toContain("| db: findPage | faster | -10.0% |");
		expect(markdown).toContain("task `db: audit`: FAILED");
	});

	test("history is one header line, the bench p50/p95 and one line per task", () => {
		const lines = historyLines(artifact);
		expect(lines).toHaveLength(4);
		expect(lines[0]).toMatchObject({ schema: "benchkit-history/v1", at: artifact.generatedAt });
		expect(lines[1]).toMatchObject({ name: "findPage", metric: "p50 ms", value: 2 });
		expect(lines[3]).toMatchObject({ name: "db: audit", ok: false });
	});
});

describe("saveBaseline", () => {
	test("a second save merges into the same environment instead of replacing the first suite", async () => {
		const root = mkdtempSync(join(tmpdir(), "benchkit-save-"));
		try {
			const path = join(root, "baseline.json");
			const environment = artifactEnvironment();
			await saveBaseline(path, [{ kind: "bench", file: "db", name: "browse", samples: [1, 2, 3], p50Ms: 2 }], environment, undefined);
			await saveBaseline(path, [{ kind: "bench", file: "db", name: "search", samples: [1, 2, 3], p50Ms: 2 }], environment, undefined);
			const saved = normalizeBaselineFile(JSON.parse(await Bun.file(path).text()));
			expect(saved?.entries.map((entry) => entry.name)).toEqual(["browse", "search"]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("strict exit codes", () => {
	test("a failed task under --strict sets exit code 1 and still writes the JSON artifact", async () => {
		const root = mkdtempSync(join(tmpdir(), "benchkit-strict-"));
		const previous = process.exitCode;
		try {
			const file = join(root, "probe.bench.ts");
			writeFileSync(
				file,
				`import { task } from ${JSON.stringify(join(import.meta.dir, "index.ts"))};\ntask("probe: fails", () => ({ ok: false }));\n`,
			);
			const jsonPath = join(root, "out.json");
			process.exitCode = 0;
			await runDiscovery({ files: [file], command: "benchmark", targets: ["probe"], strict: true, jsonPath });
			expect(process.exitCode).toBe(1);
			expect(existsSync(jsonPath)).toBe(true);
		} finally {
			process.exitCode = previous;
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("baseline guards", () => {
	test("refuses a baseline from another environment unless overridden", async () => {
		const root = mkdtempSync(join(tmpdir(), "benchkit-env-"));
		const previous = process.exitCode;
		try {
			const file = join(root, "probe.bench.ts");
			writeFileSync(
				file,
				`import { task } from ${JSON.stringify(join(import.meta.dir, "index.ts"))};\ntask("probe: ok", () => ({ ok: true }));\n`,
			);
			const baselinePath = join(root, "baseline.json");
			await saveBaseline(baselinePath, [], { ...collectEnvironment(), cpuModel: "another cpu" }, undefined);

			process.exitCode = 0;
			await runDiscovery({ files: [file], command: "benchmark", targets: ["probe"], compareBaseline: baselinePath, strict: true });
			expect(process.exitCode).toBe(1);

			process.exitCode = 0;
			await runDiscovery({
				files: [file],
				command: "benchmark",
				targets: ["probe"],
				compareBaseline: baselinePath,
				strict: true,
				allowEnvironmentMismatch: true,
			});
			expect(process.exitCode).toBe(0);
		} finally {
			process.exitCode = previous;
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("strict fails on a baseline unit that did not run, unless --only excludes it", async () => {
		const root = mkdtempSync(join(tmpdir(), "benchkit-missing-"));
		const previous = process.exitCode;
		try {
			const file = join(root, "probe.bench.ts");
			writeFileSync(
				file,
				`import { task } from ${JSON.stringify(join(import.meta.dir, "index.ts"))};\ntask("probe: ok", () => ({ ok: true }));\n`,
			);
			const baselinePath = join(root, "baseline.json");
			await saveBaseline(
				baselinePath,
				[{ kind: "bench", file: "probe", name: "ghost", samples: [1, 2, 3], p50Ms: 2 }],
				collectEnvironment(),
				undefined,
			);

			process.exitCode = 0;
			await runDiscovery({ files: [file], command: "benchmark", targets: ["probe"], compareBaseline: baselinePath, strict: true });
			expect(process.exitCode).toBe(1);

			// A second, fresh file: the only-filtered run must actually execute a unit
			// (a cached import would register none and fail for the wrong reason).
			const secondFile = join(root, "probe2.bench.ts");
			writeFileSync(
				secondFile,
				`import { task } from ${JSON.stringify(join(import.meta.dir, "index.ts"))};\ntask("probe: ok", () => ({ ok: true }));\n`,
			);
			process.exitCode = 0;
			await runDiscovery({
				files: [secondFile],
				command: "benchmark",
				targets: ["probe2"],
				compareBaseline: baselinePath,
				strict: true,
				only: "ok",
			});
			expect(process.exitCode).toBe(0);
		} finally {
			process.exitCode = previous;
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("selectSuites", () => {
	const suites: SuiteFile[] = ["auth", "database", "http"].map((stem) => ({
		stem,
		path: `/bench/${stem}.bench.ts`,
		description: "",
		optIn: false,
		audit: false,
	}));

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

	test("all skips an opt-in suite that naming it still runs", () => {
		const withOptIn: SuiteFile[] = [
			...suites,
			{ stem: "real-data", path: "/bench/real-data.bench.ts", description: "", optIn: true, audit: false },
		];

		expect(selectSuites(withOptIn, ["all"]).selected.map((suite) => suite.stem)).toEqual(["auth", "database", "http"]);
		expect(selectSuites(withOptIn, ["real-data"]).selected.map((suite) => suite.stem)).toEqual(["real-data"]);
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
			writeFileSync(path, `${JSON.stringify({ schema: "benchkit-baseline/v2", generatedAt: "2026-01-01T00:00:00.000Z", entries: [] })}\n`);

			await expect(loadCompareBaseline(path)).resolves.toEqual({
				schema: "benchkit-baseline/v2",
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
