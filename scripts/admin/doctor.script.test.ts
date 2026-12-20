import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("doctor runs against a fresh data directory without treating its own lock file as existing data", () => {
	const root = mkdtempSync(join(tmpdir(), "rv-doctor-fresh-"));
	dirs.push(root);
	const result = Bun.spawnSync([process.execPath, "--no-env-file", "scripts/admin/doctor.script.ts"], {
		cwd: join(import.meta.dir, "../.."),
		env: {
			...Bun.env,
			ROOT_DIR: root,
			NODE_ENV: "test",
			REELVAULT_TEST_MODE: "true",
			BETTER_AUTH_SECRET: "x".repeat(40),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const output = `${result.stdout.toString()}${result.stderr.toString()}`;

	expect(result.exitCode).toBe(0);
	expect(output).toContain("data directory");
	expect(output).toContain("database");
	expect(output).not.toContain("instance lock");
});

test("doctor refuses to run while a live server holds the instance lock", () => {
	const root = mkdtempSync(join(tmpdir(), "rv-doctor-lock-"));
	dirs.push(root);
	writeFileSync(join(root, "reelvault.pid"), `${process.pid}\n`);
	const result = Bun.spawnSync([process.execPath, "--no-env-file", "scripts/admin/doctor.script.ts"], {
		cwd: join(import.meta.dir, "../.."),
		env: {
			...Bun.env,
			ROOT_DIR: root,
			NODE_ENV: "test",
			REELVAULT_TEST_MODE: "true",
			BETTER_AUTH_SECRET: "x".repeat(40),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const output = `${result.stdout.toString()}${result.stderr.toString()}`;

	expect(result.exitCode).toBe(1);
	expect(output).toContain("instance lock");
	expect(output).toContain(String(process.pid));
});
