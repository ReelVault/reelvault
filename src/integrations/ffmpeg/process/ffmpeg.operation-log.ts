import fs from "node:fs";
import { join } from "node:path";
import type { Writable } from "node:stream";

import { serverConfig } from "@/config/server/server.config";
import { errorMessage } from "@/utils/errors/domain.errors";
import { currentLogDate } from "@/utils/logging/file-archive.utils";

const UNSAFE_ID_REGEX = /[^a-zA-Z0-9_-]/g;
/** Backlog bytes the diagnostic log may hold in memory before stderr lines are dropped instead. */
const MAX_BACKLOG_BYTES = 1024 * 1024;
/** Cap one ffmpeg operation log on disk; stderr lines past it are dropped. */
const MAX_OPERATION_LOG_BYTES = 10 * 1024 * 1024;
const LOG_DIRECTORY_MODE = 0o700;
const LOG_FILE_MODE = 0o600;
/**
 * How long stderr monitoring waits for this log to drain before resuming and
 * dropping lines until it does. Awaiting drain forever would let a stalled
 * disk stall ffmpeg's stderr pipe (and with it the transcode) indefinitely;
 * this log is best-effort diagnostics, so resuming wins over completeness.
 */
const LOG_DRAIN_WAIT_MS = 500;
/** Dated directories already created this process — one mkdir per day, not one per session/seek. */
const createdDirectories = new Set<string>();

/**
 * Creates the dated log directory at most once per process. The first call of a
 * day stays synchronous so the stream opened below can never race the mkdir and
 * drop its first lines.
 */
function ensureLogDirectory(directory: string): void {
	if (createdDirectories.has(directory)) return;

	try {
		fs.mkdirSync(directory, { recursive: true, mode: LOG_DIRECTORY_MODE });
		try {
			fs.chmodSync(directory, LOG_DIRECTORY_MODE);
		} catch {
			// Best effort on filesystems without POSIX modes.
		}
		createdDirectories.add(directory);
	} catch {
		// Best-effort; the stream's error handler still swallows write failures.
		// An unsuccessful mkdir is not cached, so the next log can retry.
	}
}

/** The operation id as it appears in a log file name: characters outside `[a-zA-Z0-9_-]` become `_`. */
export function operationLogSegment(operationId: string): string {
	return operationId.replaceAll(UNSAFE_ID_REGEX, "_");
}

export interface FfmpegOperationLogOptions {
	operationId: string;
	mode: "direct-stream" | "transcode";
	inputPath: string;
	outputPath: string;
	command: readonly string[];
	logsDirectory?: string | undefined;
	/** Destination stream, defaulting to an append stream at `filePath`; the seam for a stalled-disk fake in tests. */
	stream?: Writable | undefined;
}

export class FfmpegOperationLog {
	readonly filePath: string;
	private readonly stream: Writable;
	private readonly startedAt = Date.now();
	private finished = false;
	private streamFailed = false;
	private writtenBytes = 0;
	private capped = false;
	private drainPromise: Promise<void> | undefined;
	private resolveDrain: (() => void) | undefined;

	constructor(options: FfmpegOperationLogOptions) {
		const dateDirectory = join(options.logsDirectory ?? serverConfig.paths.logs, "ffmpeg", currentLogDate());
		ensureLogDirectory(dateDirectory);

		const modePrefix = options.mode === "transcode" ? "FFmpeg.Transcode" : "FFmpeg.DirectStream";
		const dateStr = new Date(this.startedAt).toISOString().replace("T", "_").replaceAll(":", "-").slice(0, 19);
		const safeOperationId = operationLogSegment(options.operationId);
		this.filePath = join(dateDirectory, `${modePrefix}-${dateStr}_${safeOperationId}.log`);
		this.stream = options.stream ?? fs.createWriteStream(this.filePath, { flags: "a", mode: LOG_FILE_MODE });
		this.stream.on("error", () => {
			this.streamFailed = true;
			this.settleDrain();
		});
		this.writeLine("=== FFmpeg operation started ===");
		this.writeLine(`operationId: ${options.operationId}`);
		this.writeLine(`mode: ${options.mode}`);
		this.writeLine(`input: ${options.inputPath}`);
		this.writeLine(`output: ${options.outputPath}`);
		this.writeLine(`command: ${options.command.map(quoteShellArgument).join(" ")}`);
		this.writeLine(`startedAt: ${new Date(this.startedAt).toISOString()}`);
	}

	writeProcessId(processId: number): void {
		this.writeLine(`processId: ${processId}`);
	}

	/**
	 * Writes one stderr chunk, waiting for the log stream to drain when its
	 * buffer is full. The caller (the builder's monitor) awaits this, so a
	 * slow disk pauses stderr reading instead of growing this buffer without
	 * bound. Once the drain wait times out the line above is already queued,
	 * later lines are dropped until the queued bytes drain, and the monitor
	 * resumes — a diagnostic log must not stall ffmpeg indefinitely.
	 */
	async writeStderr(text: string): Promise<void> {
		if (this.finished || this.streamFailed || this.capped) return;
		if (this.drainPromise || this.stream.writableLength >= MAX_BACKLOG_BYTES) return;
		if (this.enqueueLine(`[stderr] ${text.trimEnd()}`)) return;

		await this.waitForDrain();
	}

	finish(exitCode: number | null, signalCode: NodeJS.Signals | number | null, error?: unknown): Promise<void> {
		if (this.finished) return Promise.resolve();

		this.writeLine(`exitCode: ${exitCode ?? "null"}`);
		this.writeLine(`signalCode: ${signalCode ?? "null"}`);
		this.writeLine(`finishedAt: ${new Date().toISOString()}`);
		this.writeLine(`durationMs: ${Date.now() - this.startedAt}`);

		if (error) this.writeLine(`error: ${errorMessage(error)}`);

		this.writeLine("=== FFmpeg operation finished ===");
		this.finished = true;
		this.settleDrain();

		return new Promise((resolve) => {
			this.stream.end(resolve);
		});
	}

	/** Structural lines (header/footer) always queue: they are few, and `end()` flushes them. */
	private writeLine(line: string): void {
		if (this.finished || this.streamFailed) return;

		this.enqueueLine(line);
	}

	private enqueueLine(line: string): boolean {
		const bytes = Buffer.byteLength(line) + 1;
		if (this.writtenBytes + bytes > MAX_OPERATION_LOG_BYTES) {
			if (!this.capped) {
				this.capped = true;
				this.writtenBytes += bytes;
				const marker = `[stderr][truncated after ${MAX_OPERATION_LOG_BYTES} bytes]\n`;

				return this.stream.write(marker);
			}

			return true;
		}

		this.writtenBytes += bytes;

		return this.stream.write(`${line}\n`);
	}

	private async waitForDrain(): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timedOut = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, LOG_DRAIN_WAIT_MS);
		});

		try {
			await Promise.race([this.ensureDrainWatcher(), timedOut]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	/**
	 * The one pending drain wait, resolved by `drain`/`close` or a stream
	 * error. While it is pending the log is saturated and stderr lines drop:
	 * that is what bounds memory when the timed-out wait above has already
	 * let the monitor resume.
	 */
	private ensureDrainWatcher(): Promise<void> {
		if (!this.drainPromise) {
			this.drainPromise = new Promise<void>((resolve) => {
				this.resolveDrain = resolve;
			});
			this.stream.once("drain", () => this.settleDrain());
			this.stream.once("close", () => this.settleDrain());
		}

		return this.drainPromise;
	}

	private settleDrain(): void {
		this.drainPromise = undefined;
		const resolve = this.resolveDrain;
		this.resolveDrain = undefined;
		resolve?.();
	}
}

function quoteShellArgument(argument: string): string {
	return `'${argument.replaceAll("'", String.raw`'\''`)}'`;
}
