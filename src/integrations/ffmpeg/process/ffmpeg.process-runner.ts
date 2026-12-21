import { serverConfig } from "@/config/server/server.config";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { detach } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";

import { killFfmpegProcessGracefully } from "./ffmpeg.process";
import type { FfmpegProcessPurpose } from "./ffmpeg.process-tracker";
import { runTracked } from "./ffmpeg.spawn.utils";

export interface SpawnCollectResult {
	exitCode: number;
	stdout: string;
	stderr: string;
	timedOut: boolean;
}

export interface SpawnCollectOptions {
	cmd: string[];
	timeoutMs?: number | undefined;
	purpose: FfmpegProcessPurpose;
	/**
	 * Bun's per-stream buffer cap for piped stdout. Defaults to the ffprobe
	 * ceiling (`serverConfig.ffprobe.maxOutputBytes`); past it Bun kills the
	 * child, so the collected text stays bounded and the exit code is non-zero.
	 */
	maxBuffer?: number | undefined;
	/** `"ignore"` discards stdout instead of piping and collecting it; the result's stdout is then empty. */
	stdout?: "pipe" | "ignore" | undefined;
	/** Aborting ends the child (SIGTERM, then SIGKILL) and rejects with the cancellation error. */
	signal?: AbortSignal | undefined;
}

/** Default Bun buffer cap for collected stdout: ffprobe's existing 8 MiB ceiling. Read at call time, never captured at module scope. */
function defaultMaxBufferBytes(): number {
	return serverConfig.ffprobe.maxOutputBytes;
}

/**
 * Spawns a short-lived ffmpeg/ffprobe process, tracks it, enforces a hard
 * timeout (SIGKILL) and collects stdout/stderr as text within a buffer cap
 * (or discards stdout with `stdout: "ignore"`). Streaming runs with output
 * caps or graceful kills use the dedicated FFmpeg runner.
 */
export async function spawnAndCollect({
	cmd,
	timeoutMs,
	purpose,
	maxBuffer,
	stdout,
	signal,
}: SpawnCollectOptions): Promise<SpawnCollectResult> {
	throwIfAborted(signal);

	const stdoutMode = stdout ?? "pipe";
	const tracked = runTracked({
		cmd,
		purpose,
		stdout: stdoutMode,
		maxBuffer: stdoutMode === "pipe" ? (maxBuffer ?? defaultMaxBufferBytes()) : undefined,
		timeoutMs,
		signal,
		onAbort: (process, boundReap) => {
			detach(
				(async () => {
					try {
						await killFfmpegProcessGracefully(process, undefined, boundReap);
					} catch {
						// Graceful-kill failures are non-fatal; the abort already fired.
					}
				})(),
			);
		},
		// A process stuck in an uninterruptible state never reaps after SIGKILL;
		// the bounded reap wait is what releases the caller's semaphore slot.
		unreapedMessage: "Process did not exit after SIGKILL",
	});

	const stdoutStream = tracked.process.stdout;
	const stderrStream = tracked.process.stderr;
	if (stdoutMode === "pipe" && (typeof stdoutStream === "number" || typeof stderrStream === "number")) {
		tracked.cleanup();
		throw new DomainError("internal", "FFmpeg output is not piped", { code: "ffmpeg.start_failed" });
	}

	let stdoutPromise: Promise<string>;
	if (stdoutMode === "ignore") {
		stdoutPromise = Promise.resolve("");
	} else {
		stdoutPromise = new Response(stdoutStream).text();
	}

	try {
		const [exitCode, stdoutText, stderr] = await Promise.race([
			Promise.all([tracked.process.exited, stdoutPromise, new Response(stderrStream).text()]),
			tracked.unreaped,
		]);
		throwIfAborted(signal);

		return { exitCode, stdout: stdoutText, stderr, timedOut: tracked.timedOut() };
	} catch (error) {
		throwIfAborted(signal);
		throw error;
	} finally {
		tracked.cleanup();
	}
}
