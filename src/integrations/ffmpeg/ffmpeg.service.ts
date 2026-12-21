import type { Subprocess } from "bun";

import { serverConfig } from "@/config/server/server.config";
import { FFmpegBuilder } from "@/integrations/ffmpeg/args/ffmpeg.builder";
import { killFfmpegProcessGracefully } from "@/integrations/ffmpeg/process/ffmpeg.process";
import { type FfmpegProcessPurpose, ffmpegProcessTracker } from "@/integrations/ffmpeg/process/ffmpeg.process-tracker";
import { runTracked } from "@/integrations/ffmpeg/process/ffmpeg.spawn.utils";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { detach } from "@/utils/async/promise.utils";
import { MIB } from "@/utils/bytes/bytes.utils";
import { DomainError } from "@/utils/errors/domain.errors";

import { assertFFMpegAvailable } from "./ffmpeg.environment";

export interface FfmpegRunOptions {
	signal?: AbortSignal | undefined;
	stdout?: "pipe" | "ignore" | undefined;
	/** Hard wall-clock limit. On expiry the process is killed gracefully (SIGTERM → SIGKILL) and the call throws. */
	timeoutMs?: number | undefined;
	/**
	 * Maximum number of stdout bytes to accept; defaults to
	 * the plugin ffmpeg ceiling. Exceeding it kills the process and throws
	 * `ffmpeg.output_limit_exceeded` — output is never silently truncated.
	 */
	maxOutputBytes?: number | undefined;
	/**
	 * Maximum number of stderr bytes retained. ffmpeg writes progress and stats
	 * for the whole decode (e.g. loudnorm streams a line per frame), so stderr is
	 * capped by keeping the LAST maxStderrBytes — errors and JSON reports are
	 * always at the end of the stream.
	 */
	maxStderrBytes?: number | undefined;
	/** Defaults to "background": the server rescue system may kill it under pressure. */
	purpose?: FfmpegProcessPurpose | undefined;
}

/** Default retention for stderr (4 MiB tail). */
const DEFAULT_MAX_STDERR_BYTES = 4 * MIB;

/**
 * Default ceiling for piped stdout when a caller passes no `maxOutputBytes`:
 * the same 10 MiB cap the plugin ffmpeg captures already use
 * (`serverConfig.plugins.ffmpeg.maxOutputBytes`), so an uncapped call cannot
 * buffer a child's whole output without bound.
 */
/** Read at call time, never captured at module scope: a frozen copy would silently outlive a config change. */
function defaultMaxOutputBytes(): number {
	return serverConfig.plugins.ffmpeg.maxOutputBytes;
}

interface FfmpegExecutionResult {
	exitCode: number | null;
	stdout: Uint8Array;
	stderr: string;
	/** Peak resident set size of the child, when the runtime reports it. */
	maxRssBytes?: number | undefined;
}

/** Diagnostic-only peak RSS; a missing or failing runtime API must never fail a completed run. */
function readMaxRssBytes(process: Subprocess): number | undefined {
	try {
		return process.resourceUsage()?.maxRSS;
	} catch {
		return undefined;
	}
}

export const ffMpegService = {
	isAvailable(): boolean {
		try {
			assertFFMpegAvailable();

			return true;
		} catch {
			return false;
		}
	},

	killAll(): void {
		ffmpegProcessTracker.killAll();
	},

	create() {
		assertFFMpegAvailable();

		return new FFmpegBuilder();
	},

	async runToCompletion(args: string[], optionsOrSignal?: AbortSignal | FfmpegRunOptions): Promise<FfmpegExecutionResult> {
		assertFFMpegAvailable();
		const options: FfmpegRunOptions = optionsOrSignal instanceof AbortSignal ? { signal: optionsOrSignal } : (optionsOrSignal ?? {});
		const signal = options.signal;
		const stdoutMode = options.stdout ?? "pipe";
		const { timeoutMs } = options;
		const maxOutputBytes = options.maxOutputBytes ?? defaultMaxOutputBytes();
		const maxStderrBytes = options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES;

		throwIfAborted(signal);

		const tracked = runTracked({
			cmd: [serverConfig.ffmpeg.path, ...args],
			purpose: options.purpose ?? "background",
			stdout: stdoutMode,
			timeoutMs,
			signal,
			onTimeout: (process, boundReap) => {
				detach(
					(async () => {
						try {
							await killFfmpegProcessGracefully(process, undefined, boundReap);
						} catch {
							// Graceful-kill failures are non-fatal; the timeout already fired.
						}
					})(),
				);
			},
			unreapedMessage: "FFmpeg did not exit after SIGKILL",
		});

		const process = tracked.process;
		const stdoutStream = process.stdout;
		const stderrStream = process.stderr;
		if (stdoutMode === "pipe" && (!stdoutStream || typeof stdoutStream === "number")) {
			process.kill("SIGKILL");
			tracked.cleanup();
			throw new DomainError("internal", "FFmpeg execution could not start", { code: "ffmpeg.start_failed" });
		}

		try {
			let stdoutPromise: Promise<Uint8Array>;
			if (stdoutMode === "pipe" && stdoutStream && typeof stdoutStream !== "number") {
				stdoutPromise = collectStdout(stdoutStream, maxOutputBytes, () => {
					process.kill("SIGKILL");
				});
			} else {
				stdoutPromise = Promise.resolve(new Uint8Array(0));
			}
			const [exitCode, stdout, stderr] = await Promise.race([
				Promise.all([process.exited, stdoutPromise, collectStderrTail(stderrStream, maxStderrBytes)]),
				tracked.unreaped,
			]);
			throwIfAborted(signal);

			if (tracked.timedOut() && timeoutMs !== undefined) {
				throw new DomainError("timeout", `FFmpeg execution timed out after ${timeoutMs}ms`, { code: "ffmpeg.timeout" });
			}

			const maxRssBytes = readMaxRssBytes(process);

			return {
				exitCode,
				stdout,
				stderr,
				...(maxRssBytes === undefined ? {} : { maxRssBytes }),
			};
		} finally {
			tracked.cleanup();
		}
	},
};

/** Reads a stream to its end, handing each chunk to `onChunk` as it arrives. */
async function readChunks(stream: ReadableStream<Uint8Array>, onChunk: (chunk: Uint8Array) => void): Promise<void> {
	const reader = stream.getReader();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;

			onChunk(value);
		}
	} finally {
		reader.releaseLock();
	}
}

/**
 * Consumes the whole stderr stream but retains only the last `maxBytes` bytes.
 * ffmpeg emits per-frame progress/stats for the entire decode, so buffering the
 * full stream would grow with file length (a 4-hour loudnorm analysis streams
 * tens of MB); the useful output — errors and JSON reports — is always at the end.
 */
async function collectStderrTail(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
	const chunks: Uint8Array[] = [];
	let head = 0;
	let retainedBytes = 0;
	const decoder = new TextDecoder();

	await readChunks(stream, (value) => {
		chunks.push(value);
		retainedBytes += value.byteLength;
		while (retainedBytes > maxBytes && chunks.length - head > 1) {
			const dropped = chunks[head];
			if (dropped === undefined) break;

			head++;
			retainedBytes -= dropped.byteLength;
			if (head >= 512 && head * 2 >= chunks.length) {
				chunks.splice(0, head);
				head = 0;
			}
		}
	});

	const parts: string[] = [];
	for (let index = head; index < chunks.length; index++) {
		const chunk = chunks[index];
		if (chunk !== undefined) parts.push(decoder.decode(chunk, { stream: true }));
	}

	parts.push(decoder.decode());

	return parts.join("");
}

/**
 * Reads stdout chunk by chunk so the output size is capped even when FFmpeg
 * misbehaves. Bytes are only buffered while the total stays within the limit;
 * past it the process is killed and the whole call fails with
 * `ffmpeg.output_limit_exceeded`. Callers always pass a cap (explicit or the
 * default above), so retained bytes never grow past the limit plus the chunk
 * that crossed it.
 */
async function collectStdout(stream: ReadableStream<Uint8Array>, maxOutputBytes: number, kill: () => void): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	let totalBytes = 0;
	await readChunks(stream, (value) => {
		totalBytes += value.byteLength;
		if (totalBytes > maxOutputBytes) {
			kill();
			throw new DomainError("internal", `FFmpeg stdout exceeded the maximum output size of ${maxOutputBytes} bytes`, {
				code: "ffmpeg.output_limit_exceeded",
			});
		}

		chunks.push(value);
	});

	const output = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		output.set(chunk, offset);
		offset += chunk.byteLength;
	}

	return output;
}
