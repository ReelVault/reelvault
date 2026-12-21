import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { restrictToOwnerSync } from "./file.utils";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("warns once per path when an owner-only chmod fails", () => {
	const root = mkdtempSync(join(tmpdir(), "rv-owner-restriction-"));
	dirs.push(root);
	const probe = join(root, "probe.sqlite");
	writeFileSync(probe, "secret");
	chmodSync(probe, 0o644);
	restrictToOwnerSync(probe);
	expect(statSync(probe).mode & 0o777).toBe(0o600);

	const first = join(root, "loop-one.sqlite");
	const second = join(root, "loop-two.sqlite");
	symlinkSync("loop-one.sqlite", first);
	symlinkSync("loop-two.sqlite", second);
	const script = [
		'import { restrictToOwnerSync } from "./src/utils/filesystem/file.utils.ts";',
		'import { flushLogs } from "./src/utils/logging/logger.utils.ts";',
		"restrictToOwnerSync(process.argv[1]);",
		"restrictToOwnerSync(process.argv[1]);",
		"restrictToOwnerSync(process.argv[2]);",
		"await flushLogs();",
	].join("\n");
	const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script, first, second], {
		cwd: join(import.meta.dir, "../../.."),
		env: {
			...Bun.env,
			ROOT_DIR: root,
			NODE_ENV: "test",
			REELVAULT_TEST_MODE: "false",
			LOG_LEVEL: "warn",
			BETTER_AUTH_SECRET: "x".repeat(40),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const lines = result.stdout
		.toString()
		.split("\n")
		.filter((line) => line.includes("Could not restrict path to owner-only permissions"));

	expect(result.exitCode).toBe(0);
	expect(lines).toHaveLength(2);
	expect(lines[0]).toContain(first);
	expect(lines[1]).toContain(second);
});
