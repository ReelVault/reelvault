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

	test("still reports a child that runs past its timeout as timed out", async () => {
		const result = await spawnAndCollect({
			cmd: [process.execPath, "-e", "setTimeout(() => {}, 2_000)"],
			purpose: "probe",
			timeoutMs: 50,
		});

		expect(result.timedOut).toBeTrue();
	});
});
