import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The merged-coverage check runs as a script (it executes on import), so each case
 * spawns it against a written lcov directory and asserts its exit code: the floors
 * fail a full run, and `--report-only` publishes the same numbers for a
 * diff-selected pull-request run without failing it.
 */

const SCRIPT = join(import.meta.dir, "coverage-check.script.ts");
const roots: string[] = [];

afterAll(async () => {
	for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function lcovDir(lcov: string): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "reelvault-coverage-check-"));
	roots.push(root);
	await mkdir(join(root, "shard-1"));
	await writeFile(join(root, "shard-1", "lcov.info"), lcov);

	return root;
}

/** One uncovered line. */
const UNCOVERED = "SF:src/example.ts\nFNF:1\nFNH:0\nFNDA:0,example\nDA:1,0\nLF:1\nLH:0\nend_of_record\n";
/** One covered line; still no record for the security files, which a full run requires. */
const COVERED = "SF:src/example.ts\nFNF:1\nFNH:1\nFNDA:1,example\nDA:1,1\nLF:1\nLH:1\nend_of_record\n";

async function runCheck(directory: string, ...flags: string[]): Promise<number> {
	const child = Bun.spawn({
		cmd: [process.execPath, SCRIPT, "--merge", directory, ...flags],
		stdout: "ignore",
		stderr: "ignore",
	});

	return await child.exited;
}

describe("coverage-check --merge", () => {
	test("fails a full run below the line floor", async () => {
		expect(await runCheck(await lcovDir(UNCOVERED))).toBe(1);
	});

	test("reports without failing when --report-only is given", async () => {
		expect(await runCheck(await lcovDir(UNCOVERED), "--report-only")).toBe(0);
	});

	test("a security file missing from a selected run does not fail the report-only check", async () => {
		// The report-only run of a pull request can skip the file's tests entirely; a full run still fails on it.
		expect(await runCheck(await lcovDir(COVERED), "--report-only")).toBe(0);
		expect(await runCheck(await lcovDir(COVERED))).toBe(1);
	});
});
