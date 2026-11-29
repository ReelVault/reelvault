import fs from "node:fs";
import { join } from "node:path";
import { serverConfig } from "@/config/server/server.config";
import { errorMessage } from "@/utils/domain.errors";
import { currentLogDate } from "@/utils/logging/file-archive.utils";

const UNSAFE_ID_REGEX = /[^a-zA-Z0-9_-]/g;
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
		fs.mkdirSync(directory, { recursive: true });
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
}

export class FfmpegOperationLog {
	readonly filePath: string;
	private readonly stream: fs.WriteStream;
	private readonly startedAt = Date.now();
	private finished = false;

	constructor(options: FfmpegOperationLogOptions) {
		const dateDirectory = join(options.logsDirectory ?? serverConfig.paths.logs, "ffmpeg", currentLogDate());
		ensureLogDirectory(dateDirectory);

		const modePrefix = options.mode === "transcode" ? "FFmpeg.Transcode" : "FFmpeg.DirectStream";
		const dateStr = new Date(this.startedAt).toISOString().replace("T", "_").replaceAll(":", "-").slice(0, 19);
		const safeOperationId = operationLogSegment(options.operationId);
		this.filePath = join(dateDirectory, `${modePrefix}-${dateStr}_${safeOperationId}.log`);
		this.stream = fs.createWriteStream(this.filePath, { flags: "a" });
		this.stream.on("error", () => {
			/* intentionally empty */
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

	writeStderr(text: string): void {
		this.writeLine(`[stderr] ${text.trimEnd()}`);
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

		return new Promise((resolve) => {
			this.stream.end(resolve);
		});
	}

	private writeLine(line: string): void {
		if (this.finished) return;

		this.stream.write(`${line}\n`);
	}
}

function quoteShellArgument(argument: string): string {
	return `'${argument.replaceAll("'", String.raw`'\''`)}'`;
}
