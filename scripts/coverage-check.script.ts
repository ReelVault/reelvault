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
const LINE_COVERAGE_FLOOR = 75;
/** Only the server sources count; the benchmark kit and the test fixtures do not. */
const COVERED_PREFIX = "src/";

interface FileCoverage {
	file: string;
	/** Line number → hit count. */
	lines: Map<number, number>;
}

function parseLcov(lcov: string): FileCoverage[] {
	const files: FileCoverage[] = [];
	let current: FileCoverage | undefined;

	for (const line of lcov.split("\n")) {
		if (line.startsWith("SF:")) {
			current = { file: line.slice(3).trim(), lines: new Map() };
		} else if (line.startsWith("DA:") && current) {
			const [number, hits] = line.slice(3).split(",");
			const lineNumber = Number(number);
			if (Number.isFinite(lineNumber)) current.lines.set(lineNumber, Number(hits) || 0);
		} else if (line === "end_of_record" && current) {
			files.push(current);
			current = undefined;
		}
	}

	return files;
}

/** A source file can be imported by tests in several shards: a line is covered if any shard hit it. */
function mergeCoverage(files: readonly FileCoverage[]): FileCoverage[] {
	const merged = new Map<string, Map<number, number>>();
	for (const entry of files) {
		const lines = merged.get(entry.file) ?? new Map<number, number>();
		for (const [line, hits] of entry.lines) lines.set(line, Math.max(lines.get(line) ?? 0, hits));
		merged.set(entry.file, lines);
	}

	return [...merged].map(([file, lines]) => ({ file, lines }));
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

function checkFloor(files: readonly FileCoverage[]): void {
	const lines = files.reduce((total, entry) => total + entry.lines.size, 0);
	const covered = files.reduce((total, entry) => total + [...entry.lines.values()].filter((hits) => hits > 0).length, 0);
	const percentage = lines === 0 ? 100 : (covered / lines) * 100;
	const report = percentage.toFixed(2);

	console.log(`Line coverage of ${COVERED_PREFIX}: ${report}% (${covered}/${lines} lines in ${files.length} files)`);
	if (percentage < LINE_COVERAGE_FLOOR) {
		console.error(`Coverage ${report}% is below the ${LINE_COVERAGE_FLOOR}% floor.`);
		process.exit(1);
	}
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
