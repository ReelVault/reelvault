import { describe, expect, test } from "bun:test";

import { spawnAndCollect } from "./ffmpeg.process-runner";

describe("spawnAndCollect", () => {
	test("aborting a long-running child settles with the cancellation error and leaves no child behind", async () => {
		const token = crypto.randomUUID();
		const controller = new AbortController();
		const pending = spawnAndCollect({
			// The token rides in the child's command line so pgrep can prove it is gone afterwards.
			cmd: [process.execPath, "-e", `// ${token}\nsetTimeout(() => {}, 10_000)`],
			purpose: "probe",
			signal: controller.signal,
		});

		controller.abort();

		await expect(pending).rejects.toMatchObject({ name: "CancellationError" });

		const pgrep = Bun.spawn(["pgrep", "-f", token], { stdout: "pipe", stderr: "pipe" });
		expect(await pgrep.exited).toBe(1);
	});

	test("collects a short child to completion when no signal is given", async () => {
		const result = await spawnAndCollect({
			cmd: [process.execPath, "-e", "process.stdout.write('probe-ok')"],
			purpose: "probe",
		});

		expect(result).toMatchObject({ exitCode: 0, stdout: "probe-ok", timedOut: false });
	});

	test("bounds collected stdout at the default buffer cap when a child floods it", async () => {
		const result = await spawnAndCollect({
			cmd: [process.execPath, "-e", 'process.stdout.write("x".repeat(20_000_000))'],
			purpose: "probe",
			timeoutMs: 10_000,
		});

		// Bun kills the child past the 8 MiB default cap (plus at most one
		// in-flight read chunk), so the run ends non-zero with bounded text
		// instead of the child's full 20 MB.
		expect(result.timedOut).toBeFalse();
		expect(result.exitCode).not.toBe(0);
		expect(result.stdout.length).toBeLessThanOrEqual(8 * 1024 * 1024 + 256 * 1024);
	}, 15_000);

	test("discards a flooding child's stdout when stdout is ignored", async () => {
		const result = await spawnAndCollect({
			cmd: [process.execPath, "-e", 'process.stdout.write("x".repeat(500_000))'],
			purpose: "probe",
			stdout: "ignore",
		});

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe("");
	}, 15_000);

	test("still reports a child that runs past its timeout as timed out", async () => {
		const result = await spawnAndCollect({
			cmd: [process.execPath, "-e", "setTimeout(() => {}, 2_000)"],
			purpose: "probe",
			timeoutMs: 50,
		});

		expect(result.timedOut).toBeTrue();
	});
});
