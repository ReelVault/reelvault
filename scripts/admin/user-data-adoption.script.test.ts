import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTreeSync } from "@/utils/filesystem/directory.utils";

/** The CLI is the only adopted surface, so it is exercised as a separate process like the other admin commands. */
const REPO_ROOT = join(import.meta.dir, "..", "..");
const dataRoots: string[] = [];

afterAll(() => {
	for (const dir of dataRoots.splice(0)) removeTreeSync(dir);
});

async function runScript(args: string[]): Promise<{ exitCode: number; output: string }> {
	const dataRoot = mkdtempSync(join(tmpdir(), "rv-adoption-cli-"));
	dataRoots.push(dataRoot);
	const proc = Bun.spawn(["bun", "scripts/admin/user-data-adoption.script.ts", ...args], {
		cwd: REPO_ROOT,
		env: { ...process.env, ROOT_DIR: dataRoot, DB_FILE_NAME: "cli.sqlite" },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);

	return { exitCode: await proc.exited, output: `${stdout}${stderr}` };
}

describe("user data adoption CLI", () => {
	test("refuses to run without a manifest", async () => {
		const result = await runScript([]);

		expect(result.exitCode).toBe(1);
		expect(result.output).toContain("--manifest=<path>");
	});

	test("a dry run reports a plan with no applied rows", async () => {
		const manifestDir = mkdtempSync(join(tmpdir(), "rv-adoption-manifest-"));
		dataRoots.push(manifestDir);
		const manifestPath = join(manifestDir, "manifest.json");
		writeFileSync(
			manifestPath,
			JSON.stringify({
				format: "reelvault.user-data-adoption",
				formatVersion: 1,
				sourceBackup: join(manifestDir, "missing.sqlite"),
				owners: [{ sourceUserId: "old-user", targetUserId: "new-user", profiles: [] }],
			}),
		);

		const result = await runScript([`--manifest=${manifestPath}`]);

		expect(result.exitCode).toBe(0);
		const report = JSON.parse(result.output);
		expect(report).toMatchObject({ applied: 0, skipped: 0, conflicts: 0, plan: { items: [{ status: "failed" }] } });
	});
});
