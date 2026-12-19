/**
 * `bun run coverage` — runs the suite with coverage and fails when a test fails
 * or the production code drops below the line-coverage floor, so CI runs the
 * suite once. The floor is a guard against silent erosion, not a target: the
 * number moves with the code.
 *
 * `bun run coverage --merge <dir>` skips the run: it merges the lcov files the
 * sharded CI jobs wrote under <dir> and applies the same floor. Each test file
 * runs in exactly one shard, so a line is covered when any shard hit it.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The share of production lines the suite has to cover. */
const LINE_COVERAGE_FLOOR = 85;
/** The share of production functions the suite has to cover; applied only when the lcov carries function records. */
const FUNCTION_COVERAGE_FLOOR = 80;
/**
 * Per-file line floors for security code. This is a ratchet, not a target: each value is
 * the line coverage measured on 2026-12-19 by one scoped coverage run per file's own tests
 * (V-83 in `=plans/`), rounded down. The merged CI run executes more tests than those own
 * runs, so raise a value once CI reports the merged number; never lower one without a
 * written reason. A listed file missing from the report fails too - a rename must update
 * this list, not silently drop the floor.
 */
const SECURITY_FILE_FLOORS: ReadonlyMap<string, number> = new Map([
	["src/api/middleware/auth/auth-origin.guard.ts", 97],
	["src/api/middleware/auth/auth.middleware.ts", 78],
	["src/plugins/lifecycle/host/plugin-host.factory.ts", 85],
	["src/services/auth/sessions/session-resolver.service.ts", 88],
	["src/utils/filesystem/path.utils.ts", 95],
	["src/utils/http/cookie-domain.utils.ts", 96],
	["src/utils/http/cookie-scheme.utils.ts", 94],
	["src/utils/http/origin-trust.utils.ts", 96],
	["src/utils/http/url-guard.utils.ts", 93],
]);
/** Only the server sources count; the benchmark kit and the test fixtures do not. */
const COVERED_PREFIX = "src/";

/**
 * `--report-only` prints the same numbers but never fails on a floor: a pull
 * request selects its tests from the diff, so a floor can be legitimately
 * unmeasured there. The floors stay blocking on main and the merge queue.
 */
const REPORT_ONLY = process.argv.includes("--report-only");

function reportFloorFailure(message: string): void {
	console.error(message);
	if (!REPORT_ONLY) process.exit(1);
	console.log("Report only: the floors are enforced on main and the merge queue, not on a selected pull-request run.");
}

interface FileCoverage {
	file: string;
	/** Line number → hit count. */
	lines: Map<number, number>;
	/** Function name → hit count (empty when the lcov reporter emits no per-function records). */
	functions: Map<string, number>;
	/** `FNF:` summary count; Bun 1.4.5 emits the summary without per-function records. */
	functionsFound: number;
	/** `FNH:` summary count. */
	functionsHit: number;
}

function parseLcov(lcov: string): FileCoverage[] {
	const files: FileCoverage[] = [];
	let current: FileCoverage | undefined;

	for (const line of lcov.split("\n")) {
		if (line.startsWith("SF:")) {
			current = { file: line.slice(3).trim(), lines: new Map(), functions: new Map(), functionsFound: 0, functionsHit: 0 };
			continue;
		}
		if (!current) continue;
		if (line === "end_of_record") {
			files.push(current);
			current = undefined;
			continue;
		}
		applyRecordLine(current, line);
	}

	return files;
}

/** One lcov record line into its file entry: line hits, per-function hits, or the FNF/FNH summary. */
function applyRecordLine(entry: FileCoverage, line: string): void {
	if (line.startsWith("DA:")) {
		const [number, hits] = line.slice(3).split(",");
		const lineNumber = Number(number);
		if (Number.isFinite(lineNumber)) entry.lines.set(lineNumber, Number(hits) || 0);
		return;
	}
	if (line.startsWith("FNDA:")) {
		const [hits, name] = line.slice(5).split(",");
		if (name) entry.functions.set(name, Number(hits) || 0);
		return;
	}
	if (line.startsWith("FNF:")) {
		entry.functionsFound = Number(line.slice(4)) || 0;
		return;
	}
	if (line.startsWith("FNH:")) entry.functionsHit = Number(line.slice(4)) || 0;
}

/** A source file can be imported by tests in several shards: a line is covered if any shard hit it. */
function mergeCoverage(files: readonly FileCoverage[]): FileCoverage[] {
	const merged = new Map<string, FileCoverage>();
	for (const entry of files) {
		const target: FileCoverage = merged.get(entry.file) ?? {
			file: entry.file,
			lines: new Map<number, number>(),
			functions: new Map<string, number>(),
			functionsFound: 0,
			functionsHit: 0,
		};
		for (const [line, hits] of entry.lines) target.lines.set(line, Math.max(target.lines.get(line) ?? 0, hits));
		for (const [name, hits] of entry.functions) target.functions.set(name, Math.max(target.functions.get(name) ?? 0, hits));
		// Without function names the per-shard hits cannot be unioned: the maximum never overstates.
		target.functionsFound = Math.max(target.functionsFound, entry.functionsFound);
		target.functionsHit = Math.max(target.functionsHit, entry.functionsHit);
		merged.set(entry.file, target);
	}

	return [...merged.values()];
}

function productionFiles(files: readonly FileCoverage[]): FileCoverage[] {
	return files.filter((entry) => entry.file.startsWith(COVERED_PREFIX) && !entry.file.includes(".test."));
}

/** The same run as `bun run test` (parallel workers, each file isolated), with coverage on. */
async function runSuite(coverageDir: string): Promise<void> {
	const proc = Bun.spawn({
		cmd: [
			process.execPath,
			"test",
			"--parallel",
			"--timeout=15000",
			"--coverage",
			"--coverage-reporter=lcov",
			`--coverage-dir=${coverageDir}`,
		],
		stdout: "ignore",
		stderr: "inherit",
	});
	const code = await proc.exited;
	if (code !== 0) {
		console.error("The test suite failed — coverage was not measured.");
		process.exit(code);
	}
}

interface ShardLcov {
	files: FileCoverage[];
	/** One lcov file per shard: a missing shard would silently shrink the denominator. */
	reports: number;
}

async function readShardLcov(directory: string): Promise<ShardLcov> {
	const files: FileCoverage[] = [];
	let reports = 0;
	for await (const path of new Bun.Glob("**/lcov.info").scan({ cwd: directory })) {
		reports += 1;
		files.push(...parseLcov(await readFile(join(directory, path), "utf8")));
	}

	return { files, reports };
}

function linePercentage(entry: FileCoverage): number {
	const total = entry.lines.size;
	if (total === 0) return 100;
	const covered = [...entry.lines.values()].filter((hits) => hits > 0).length;

	return (covered / total) * 100;
}

function checkFunctionFloor(files: readonly FileCoverage[]): void {
	let total = 0;
	let covered = 0;
	for (const entry of files) {
		// Per-function records are exact; the FNF/FNH summary is the fallback (Bun emits only the summary).
		if (entry.functions.size > 0) {
			for (const hits of entry.functions.values()) {
				total += 1;
				if (hits > 0) covered += 1;
			}
			continue;
		}
		total += entry.functionsFound;
		covered += Math.min(entry.functionsHit, entry.functionsFound);
	}
	// An lcov without function records at all cannot be judged; say so instead of failing or pretending.
	if (total === 0) {
		console.log("Function coverage: the lcov carries no function records, floor not applied.");

		return;
	}
	const percentage = (covered / total) * 100;
	console.log(`Function coverage of ${COVERED_PREFIX}: ${percentage.toFixed(2)}% (${covered}/${total} functions)`);
	if (percentage < FUNCTION_COVERAGE_FLOOR) {
		reportFloorFailure(`Function coverage ${percentage.toFixed(2)}% is below the ${FUNCTION_COVERAGE_FLOOR}% floor.`);
	}
}

function checkSecurityFileFloors(files: readonly FileCoverage[]): void {
	const byFile = new Map<string, FileCoverage>();
	for (const entry of files) byFile.set(entry.file, entry);

	const failures: string[] = [];
	for (const [file, floor] of SECURITY_FILE_FLOORS) {
		const entry = byFile.get(file);
		if (!entry) {
			// A selected PR run can skip the file's tests entirely; only a full run must report it.
			if (!REPORT_ONLY) failures.push(`${file}: no coverage record`);
			continue;
		}
		const percentage = linePercentage(entry);
		if (percentage < floor) failures.push(`${file}: ${percentage.toFixed(2)}% (floor ${floor}%)`);
	}
	if (failures.length === 0) return;

	reportFloorFailure(`Security files below their per-file line floor:\n  ${failures.join("\n  ")}`);
}

function checkFloor(files: readonly FileCoverage[]): void {
	const lines = files.reduce((total, entry) => total + entry.lines.size, 0);
	const covered = files.reduce((total, entry) => total + [...entry.lines.values()].filter((hits) => hits > 0).length, 0);
	const percentage = lines === 0 ? 100 : (covered / lines) * 100;
	const report = percentage.toFixed(2);

	console.log(`Line coverage of ${COVERED_PREFIX}: ${report}% (${covered}/${lines} lines in ${files.length} files)`);
	if (percentage < LINE_COVERAGE_FLOOR) {
		reportFloorFailure(`Coverage ${report}% is below the ${LINE_COVERAGE_FLOOR}% floor.`);
	}
	checkFunctionFloor(files);
	checkSecurityFileFloors(files);
}

async function main(): Promise<void> {
	const mergeIndex = process.argv.indexOf("--merge");
	if (mergeIndex !== -1) {
		const directory = process.argv[mergeIndex + 1];
		if (!directory) {
			console.error("--merge needs the directory that holds the shard lcov files");
			process.exit(2);
		}
		const expectedIndex = process.argv.indexOf("--expect");
		const expected = expectedIndex === -1 ? undefined : Number(process.argv[expectedIndex + 1]);
		const shards = await readShardLcov(directory);
		if (expected !== undefined && shards.reports !== expected) {
			console.error(`Expected ${expected} shard lcov reports but found ${shards.reports} under ${directory}`);
			process.exit(1);
		}
		checkFloor(productionFiles(mergeCoverage(shards.files)));
		return;
	}

	const coverageDir = await mkdtemp(join(tmpdir(), "reelvault-coverage-"));

	try {
		await runSuite(coverageDir);
		checkFloor(productionFiles(parseLcov(await readFile(join(coverageDir, "lcov.info"), "utf8"))));
	} finally {
		await rm(coverageDir, { recursive: true, force: true });
	}
}

await main();
