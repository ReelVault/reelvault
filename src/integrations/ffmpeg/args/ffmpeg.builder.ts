import type { Subprocess } from "bun";

import { serverConfig } from "@/config/server/server.config";
import { FfmpegOperationLog, type FfmpegOperationLogOptions } from "@/integrations/ffmpeg/process/ffmpeg.operation-log";
import type { FfmpegProcessPurpose } from "@/integrations/ffmpeg/process/ffmpeg.process-tracker";
import { runTracked } from "@/integrations/ffmpeg/process/ffmpeg.spawn.utils";
import { detach } from "@/utils/async/promise.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import { FFMPEG_FILE_INPUT_ARGS, FFMPEG_GLOBAL_ARGS, FFMPEG_NO_STATS_ARGS } from "./ffmpeg.args";

const logger = createLogger("FFmpegBuilder");
const LINE_SEPARATOR_PATTERN = /\r\n|\r|\n/;
const ERROR_PATTERN = /error|fatal/i;
/** Last stderr lines kept per process for failure diagnostics (see tracker.getStderrTail). */
const STDERR_TAIL_LINES = 40;

export interface FFmpegProgress {
	frame: number;
	fps: number;
	time: string;
	speed: string;
}

export class FFmpegBuilder {
	// `warning` keeps errors/warnings visible while dropping ffmpeg's per-run info
	// block; `-stats` still emits the progress line the monitor parses, so the
	// operation log for a long playback is far smaller without losing progress.
	private globalArgs: string[] = [...FFMPEG_GLOBAL_ARGS];
	private readonly _inputArgs: string[] = [];
	private inputPath?: string | undefined;
	private readonly _outputArgs: string[] = [];
	private operationLogOptions?: Omit<FfmpegOperationLogOptions, "outputPath" | "command"> | undefined;
	private operationLog?: FfmpegOperationLog | undefined;
	private monitorFinished = false;
	private exitInfo?: { exitCode: number | null; signalCode: NodeJS.Signals | number | null; error?: Bun.ErrorLike | undefined } | undefined;
	/** Rolling stderr tail — read after a crash to explain why the process died. */
	private readonly stderrTail: string[] = [];
	private stderrTailHead = 0;
	private _onProgress?: ((progress: FFmpegProgress) => void) | undefined;
	private _onError?: ((error: string) => void) | undefined;
	private _purpose: FfmpegProcessPurpose = "background";
	private _label: string | undefined = undefined;
	private _onExit?: (
		subprocess: Subprocess<"ignore", "ignore", "pipe">,
		exitCode: number | null,
		signalCode: NodeJS.Signals | number | null,
		error?: Bun.ErrorLike,
	) => void;

	inputArgs(args: string[]) {
		this._inputArgs.push(...args);

		return this;
	}

	input(path: string) {
		this.inputPath = path;

		return this;
	}

	outputArgs(args: string[]) {
		this._outputArgs.push(...args);

		return this;
	}

	/** A copy-only remux has no encoder progress: drop `-stats` and its stderr line. */
	withoutStats() {
		this.globalArgs = [...FFMPEG_NO_STATS_ARGS];

		return this;
	}

	onProgress(cb: (p: FFmpegProgress) => void) {
		this._onProgress = cb;

		return this;
	}

	onError(cb: (e: string) => void) {
		this._onError = cb;

		return this;
	}

	onExit(
		cb: (
			subprocess: Subprocess<"ignore", "ignore", "pipe">,
			exitCode: number | null,
			signalCode: NodeJS.Signals | number | null,
			error?: Bun.ErrorLike,
		) => void,
	) {
		this._onExit = cb;

		return this;
	}

	withOperationLog(options: Omit<FfmpegOperationLogOptions, "outputPath" | "command">) {
		this.operationLogOptions = options;

		return this;
	}

	/**
	 * Process purpose for the rescue system. Defaults to `"background"`
	 * (rescue-killable); playback strategies MUST opt into `"streaming"`.
	 */
	purpose(purpose: FfmpegProcessPurpose) {
		this._purpose = purpose;

		return this;
	}

	/** Free-form owner tag surfaced in the admin process list (e.g. session id). */
	label(label: string) {
		this._label = label;

		return this;
	}

	run(outputPath: string): Subprocess {
		const command = [
			serverConfig.ffmpeg.path,
			...this.globalArgs,
			...this._inputArgs,
			...(this.inputPath ? [...FFMPEG_FILE_INPUT_ARGS, "-i", this.inputPath] : []),
			...this._outputArgs,
			outputPath,
		];
		if (this.operationLogOptions) {
			try {
				this.operationLog = new FfmpegOperationLog({ ...this.operationLogOptions, outputPath, command });
				logger.debug("FFmpeg operation log created", {
					operationId: this.operationLogOptions.operationId,
					logPath: this.operationLog.filePath,
				});
			} catch (error) {
				logger.warn("Could not create FFmpeg operation log", { error });
			}
		}

		try {
			const { process } = runTracked({
				cmd: command,
				purpose: this._purpose,
				// Nothing ever reads this child's stdout (output goes to outputPath), so
				// an unconsumed pipe here would silently deadlock the session once ffmpeg
				// filled the 64 KB pipe buffer.
				stdout: "ignore",
				label: this._label,
				stderrTail: () => this.stderrTailText(),
				onExit: (subprocess, exitCode, signalCode, error) => {
					this.exitInfo = { exitCode, signalCode, error };
					try {
						this._onExit?.(subprocess, exitCode, signalCode, error);
					} finally {
						this.finishOperationLog();
					}
				},
				unreapedMessage: "FFmpeg did not exit",
			});
			this.operationLog?.writeProcessId(process.pid);

			// `stderr: "pipe"` guarantees the stream exists; monitoring finalizes the log.
			detach(this.monitorSilently(process.stderr));

			return process;
		} catch (error) {
			const log = this.operationLog;
			if (log) detach(this.finishLogSilently(log, null, null, error));

			throw error;
		}
	}

	private async attachMonitor(stderr: ReadableStream<Uint8Array>) {
		const reader = stderr.getReader();
		// {stream: true} keeps multi-byte UTF-8 sequences that span chunk boundaries intact.
		const decoder = new TextDecoder();
		// ffmpeg emits progress and log lines on \n or \r; chunks can split a line in
		// half, which previously both mangled characters and hid progress/error matches.
		let pendingLine = "";

		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;

				const chunk = decoder.decode(value, { stream: true });
				// The operation log mirrors ffmpeg's raw stderr stream, chunk for chunk.
				// Awaiting it pauses this reader while the log drains (bounded by the
				// log's own drain timeout, after which it drops lines) instead of
				// buffering a whole transcode's stderr in memory on a stalled disk.
				await this.operationLog?.writeStderr(chunk);
				const lines = (pendingLine + chunk).split(LINE_SEPARATOR_PATTERN);
				pendingLine = lines.pop() ?? "";

				for (const line of lines) {
					this.pushStderrTail(line);
					this.inspectLine(line);
				}
			}

			decoder.decode(); // flush any truncated multi-byte sequence
			if (pendingLine.length > 0) {
				this.pushStderrTail(pendingLine);
				this.inspectLine(pendingLine);
			}
		} catch {
			// Ignore stream errors
		} finally {
			this.monitorFinished = true;
			this.finishOperationLog();
		}
	}

	private pushStderrTail(line: string): void {
		const trimmed = line.trim();
		if (!trimmed) return;

		this.stderrTail.push(trimmed);
		if (this.stderrTail.length - this.stderrTailHead > STDERR_TAIL_LINES) {
			this.stderrTailHead++;
			if (this.stderrTailHead >= 512 && this.stderrTailHead * 2 >= this.stderrTail.length) {
				this.stderrTail.splice(0, this.stderrTailHead);
				this.stderrTailHead = 0;
			}
		}
	}

	private stderrTailText(): string {
		return this.stderrTail.slice(this.stderrTailHead).join("\n");
	}

	private inspectLine(line: string): void {
		if (this._onError && ERROR_PATTERN.test(line)) {
			this._onError(line.trim());
		}

		// Every line the progress pattern can match contains `frame=`, so lines
		// without it cannot be progress and skip the regex entirely.
		if (this._onProgress && line.includes("frame=")) {
			const progress = this.parseProgress(line);
			// The operation log already mirrors this stderr chunk verbatim; adding a
			// `[progress]` copy would write every stats line twice.
			if (progress) this._onProgress(progress);
		}
	}

	private finishOperationLog(): void {
		if (!(this.operationLog && this.monitorFinished && this.exitInfo)) return;

		const { exitCode, signalCode, error } = this.exitInfo;
		detach(this.finishLogSilently(this.operationLog, exitCode, signalCode, error));
	}

	/** Monitor wrapper that can never reject: monitoring is best-effort. */
	private async monitorSilently(stderr: ReadableStream<Uint8Array>): Promise<void> {
		try {
			await this.attachMonitor(stderr);
		} catch {
			// FFmpeg runs fine without progress monitoring.
		}
	}

	/** Operation-log wrapper that can never reject: log finishing is best-effort. */
	private async finishLogSilently(
		log: FfmpegOperationLog,
		exitCode: number | null,
		signalCode: NodeJS.Signals | number | null,
		error: unknown,
	): Promise<void> {
		try {
			await log.finish(exitCode, signalCode, error);
		} catch {
			// Log finishing must never affect the ffmpeg run itself.
		}
	}

	private static readonly PROGRESS_PATTERN = /frame=\s*(\d+).*?fps=\s*([\d.]+).*?time=\s*([\d:.]+).*?speed=\s*([\d.]+x)/;

	private parseProgress(text: string): FFmpegProgress | null {
		const match = text.match(FFmpegBuilder.PROGRESS_PATTERN);
		if (!(match?.[1] && match[2] && match[3] && match[4])) return null;

		return {
			frame: Number.parseInt(match[1], 10),
			fps: Number.parseFloat(match[2]),
			time: match[3],
			speed: match[4],
		};
	}
}
