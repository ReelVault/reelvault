#!/usr/bin/env bun
/**
 * Runs `bun test` under a cgroup memory cap on Linux, with swap disabled for the
 * scope, so one runaway test file kills only the test run instead of exhausting
 * the machine's RAM and swap. Falls back to a plain run when user systemd is
 * unavailable (CI containers, macOS, Windows).
 *
 * Default cap: 16G (the server suite runs ffmpeg and parallel test files).
 * Override with TEST_MEMORY_MAX (systemd size syntax, e.g. 24G).
 */

const DEFAULT_MEMORY_MAX = "16G";
const memoryMax = process.env.TEST_MEMORY_MAX ?? DEFAULT_MEMORY_MAX;
const testCommand = ["bun", "test", ...process.argv.slice(2)];

async function canCapMemory(): Promise<boolean> {
	if (process.platform !== "linux" || Bun.which("systemd-run") === null) return false;

	const probe = Bun.spawn(
		["systemd-run", "--user", "--scope", "--quiet", "-p", `MemoryMax=${memoryMax}`, "-p", "MemorySwapMax=0", "--", "true"],
		{
			stdout: "ignore",
			stderr: "ignore",
		},
	);

	return (await probe.exited) === 0;
}

const capped = await canCapMemory();
const command = capped
	? ["systemd-run", "--user", "--scope", "--quiet", "-p", `MemoryMax=${memoryMax}`, "-p", "MemorySwapMax=0", "--", ...testCommand]
	: testCommand;

const testRun = Bun.spawn(command, { stdio: ["inherit", "inherit", "inherit"] });
const exitCode = await testRun.exited;

if (capped && exitCode !== 0) {
	console.error(
		`[test-memory-guard] exited with ${exitCode} under MemoryMax=${memoryMax} (swap disabled). Exit 137/143 means the cap was hit: raise TEST_MEMORY_MAX if the suite legitimately needs more.`,
	);
}

process.exit(exitCode);
