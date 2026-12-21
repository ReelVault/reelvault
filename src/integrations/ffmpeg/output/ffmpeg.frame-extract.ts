import type { FrameExtractionRequest, FrameImageFormat } from "@reelvault/sdk/plugin";

import { FFMPEG_FILE_INPUT_ARGS, FFMPEG_LAVFI_INPUT_ARGS, FFMPEG_QUIET_ARGS } from "@/integrations/ffmpeg/args/ffmpeg.args";
import { buildFitPadFilter } from "@/integrations/ffmpeg/args/ffmpeg.filters";

/** Seeks per ffmpeg spawn for batched frame extraction. A 5/10/25 sweep kept 5: 10 measured under 5% faster at the default concurrency on 16 cores and 4% on 2 cores, at ~1.5x the per-spawn RSS. */
export const FRAME_BATCH_SIZE = 5;

interface SingleFrameCommandInput {
	inputPath: string;
	timeMs: number;
	format: FrameImageFormat;
	outputPath?: string | undefined;
	hwDecodeArgs?: string[] | undefined;
	/** The video filter arguments (`-vf …`), or none. */
	filterArgs: string[];
}

/**
 * One decoded frame at a seek position. Automatic threads start a thread per
 * core for a decode that only needs a single picture, and a batch of these runs
 * is the steady state of trickplay and thumbnails, so every frame is single-threaded.
 */
function buildSingleFrameCommand({ inputPath, timeMs, format, outputPath, hwDecodeArgs, filterArgs }: SingleFrameCommandInput): string[] {
	return [
		...FFMPEG_QUIET_ARGS,
		...(hwDecodeArgs ?? []),
		"-threads",
		"1",
		"-ss",
		(timeMs / 1000).toFixed(3),
		...FFMPEG_FILE_INPUT_ARGS,
		"-i",
		inputPath,
		"-frames:v",
		"1",
		...filterArgs,
		...codecArguments(format),
		...outputTargetArguments(outputPath),
	];
}

export function buildFrameExtractionCommand(
	inputPath: string,
	request: FrameExtractionRequest,
	outputPath?: string,
	hwDecodeArgs?: string[],
): string[] {
	return buildSingleFrameCommand({
		inputPath,
		timeMs: request.timeMs,
		format: request.format ?? "webp",
		outputPath,
		hwDecodeArgs,
		filterArgs: request.width ? ["-vf", `scale=${request.width}:-2`] : [],
	});
}

interface SingleFrameExtractionInput {
	inputPath: string;
	timeMs: number;
	width: number;
	height: number;
	format: FrameImageFormat;
	outputPath: string;
	hwDecodeArgs?: string[] | undefined;
}

export function buildSingleFrameExtractionCommand({
	inputPath,
	timeMs,
	width,
	height,
	format,
	outputPath,
	hwDecodeArgs,
}: SingleFrameExtractionInput): string[] {
	return buildSingleFrameCommand({
		inputPath,
		timeMs,
		format,
		outputPath,
		hwDecodeArgs,
		filterArgs: ["-vf", buildFitPadFilter(width, height)],
	});
}

/** One black WebP frame, rendered once and copied to every frame that could not be read. */
export function buildPlaceholderFrameCommand(width: number, height: number, outputPath: string): string[] {
	return [
		...FFMPEG_QUIET_ARGS,
		...FFMPEG_LAVFI_INPUT_ARGS,
		"-f",
		"lavfi",
		"-i",
		`color=c=black:s=${width}x${height}:d=1`,
		"-frames:v",
		"1",
		"-c:v",
		"libwebp",
		"-y",
		outputPath,
	];
}

interface BatchedFrameExtractionInput {
	inputPath: string;
	frames: ReadonlyArray<{ timeMs: number; outputPath: string }>;
	width: number;
	height: number;
	format: FrameImageFormat;
	hwDecodeArgs?: string[] | undefined;
}

/**
 * Several seeks and their WebP outputs in one ffmpeg process. Each input keeps
 * `-threads 1` and its own `-ss`, so a batch runs a few single-threaded
 * decoders instead of the 25 decoders a whole grid used to open at once.
 * Outputs map their input explicitly: ffmpeg's automatic mapping would feed
 * every input into every output.
 */
export function buildBatchedFrameExtractionCommand({
	inputPath,
	frames,
	width,
	height,
	format,
	hwDecodeArgs,
}: BatchedFrameExtractionInput): string[] {
	const inputs = frames.flatMap(({ timeMs }) => [
		...(hwDecodeArgs ?? []),
		"-threads",
		"1",
		"-ss",
		(timeMs / 1000).toFixed(3),
		...FFMPEG_FILE_INPUT_ARGS,
		"-i",
		inputPath,
	]);
	const filterArgs = ["-vf", buildFitPadFilter(width, height)];
	const outputs = frames.flatMap(({ outputPath }, index) => [
		"-map",
		`${index}:v:0`,
		"-frames:v",
		"1",
		...filterArgs,
		...codecArguments(format),
		outputPath,
	]);

	return [...FFMPEG_QUIET_ARGS, "-y", ...inputs, ...outputs];
}

export function buildSpriteTileCommand(
	framesInputPattern: string,
	columns: number,
	rows: number,
	format: FrameImageFormat,
	outputPath: string,
): string[] {
	return [
		...FFMPEG_QUIET_ARGS,
		...FFMPEG_FILE_INPUT_ARGS,
		"-i",
		framesInputPattern,
		"-vf",
		`tile=layout=${columns}x${rows}`,
		...codecArguments(format),
		...outputTargetArguments(outputPath),
	];
}

/** The encoder is chosen by output format — WebP or MJPEG for every extraction command. */
function codecArguments(format: FrameImageFormat): string[] {
	return format === "webp" ? ["-c:v", "libwebp"] : ["-c:v", "mjpeg"];
}

/** `-y <path>` for file outputs; `-f image2pipe -` when the image goes to stdout. */
function outputTargetArguments(outputPath?: string): string[] {
	return outputPath ? ["-y", outputPath] : ["-f", "image2pipe", "-"];
}
