import { describe, expect, test } from "bun:test";

import { spawn, type Subprocess } from "bun";

import { killFfmpegProcessGracefully, waitForExitWithTimeout, watchForUnreapedProcess } from "./ffmpeg.process";

/**
 * A process that ignores SIGTERM — the case a plain kill cannot end. It
 * announces that the trap is installed, so the test cannot race the shell's
 * startup and kill it with the default SIGTERM action instead.
 */
async function spawnIgnoringSigterm() {
	const process = spawn({
		cmd: ["sh", "-c", "trap '' TERM; echo ready; while true; do sleep 0.2; done"],
		stdout: "pipe",
		stderr: "ignore",
	});
	const reader = process.stdout.getReader();
	const decoder = new TextDecoder();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (decoder.decode(value, { stream: true }).includes("ready")) break;
	}
	reader.releaseLock();

	return process;
}

interface FakeKillProcess {
	process: Subprocess;
	signals: string[];
}

/**
 * A process that ignores SIGTERM and exits `exitAfterSigkillMs` after SIGKILL
 * (null: never exits) — the slow reap a stuck process produces after a kill.
 */
function fakeProcess(exitAfterSigkillMs: number | null): FakeKillProcess {
	const signals: string[] = [];
	let resolveExited: ((exitCode: number) => void) | undefined;
	const exited = new Promise<number>((resolve) => {
		resolveExited = resolve;
	});
	const process = {
		pid: 4242,
		exited,
		kill(signal: string) {
			signals.push(signal);
			if (signal !== "SIGKILL" || exitAfterSigkillMs === null) return;

			setTimeout(() => resolveExited?.(0), exitAfterSigkillMs);
		},
	} as unknown as Subprocess;

	return { process, signals };
}

describe("killFfmpegProcessGracefully", () => {
	test("ends a process that ignores SIGTERM by escalating to SIGKILL", async () => {
		const process = await spawnIgnoringSigterm();

		await killFfmpegProcessGracefully(process, 200);

		expect(await waitForExitWithTimeout(process, 5_000)).toBe(true);
		expect(process.signalCode).toBe("SIGKILL");
	}, 15_000);

	test("ends a process that exits on SIGTERM without escalating", async () => {
		const process = spawn({ cmd: ["sh", "-c", "sleep 30"], stdout: "ignore", stderr: "ignore" });
		await Bun.sleep(200);

		await killFfmpegProcessGracefully(process, 5_000);

		expect(await waitForExitWithTimeout(process, 5_000)).toBe(true);
		expect(process.signalCode).toBe("SIGTERM");
	}, 15_000);
});

describe("watchForUnreapedProcess armed by killFfmpegProcessGracefully", () => {
	// Pinned bounds: graceful wait 300 ms, process exits 500 ms after SIGKILL
	// (~800 ms), reap bound 600 ms. Arming the bound at the SIGTERM (~600 ms
	// deadline) would report a kill timeout before the exit; arming it at
	// SIGKILL (~900 ms deadline) does not.
	test("does not report a kill timeout for a process that reaps inside the bound after SIGKILL", async () => {
		const fake = fakeProcess(500);
		const watch = watchForUnreapedProcess(fake.process, "slow process did not exit", 600);
		const killing = killFfmpegProcessGracefully(fake.process, 300, watch.boundReap);

		await expect(Promise.race([fake.process.exited, watch.unreaped])).resolves.toBe(0);
		await killing;
		expect(fake.signals).toEqual(["SIGTERM", "SIGKILL"]);
	}, 15_000);

	// The process exits 900 ms after SIGKILL, past the 400 ms reap bound armed
	// at SIGKILL: the bound must still fire and report the kill timeout.
	test("reports a kill timeout when the process has not reaped one bound after SIGKILL", async () => {
		const fake = fakeProcess(900);
		const watch = watchForUnreapedProcess(fake.process, "stuck process did not exit", 400);
		const killing = killFfmpegProcessGracefully(fake.process, 200, watch.boundReap);

		const outcome = await Promise.race([
			watch.unreaped.then(
				() => "resolved",
				(error: unknown) => error,
			),
			Bun.sleep(2_000).then(() => "pending"),
		]);

		expect(outcome).toMatchObject({ category: "timeout", code: "ffmpeg.kill_timeout" });
		await killing;
		expect(fake.signals).toEqual(["SIGTERM", "SIGKILL"]);
	}, 15_000);
});
