import { extname } from "node:path";

import { FFMPEG_FILE_INPUT_ARGS } from "@/integrations/ffmpeg/args/ffmpeg.args";
import { probeBudgetForFormat } from "@/integrations/ffprobe/ffprobe.probe-budgets";

export interface WebVttExtractionOutput {
	streamIndex: number;
	outputFilePath: string;
}

/**
 * `probeBudgetForFormat` matches container names, not file extensions. Map the
 * extensions we extract from to the names it understands so a cold extraction
 * reads only the header of a well-behaved MP4/MKV.
 */
function containerNameForPath(mediaFilePath: string): "matroska" | "mp4" | undefined {
	const extension = extname(mediaFilePath).slice(1).toLowerCase();
	if (extension === "mkv" || extension === "mks") return "matroska";
	if (extension === "mp4" || extension === "m4v" || extension === "mov") return "mp4";

	return undefined;
}

/**
 * Demux a file once and write several text streams as separate WebVTT files.
 * Probe flags and `-threads` are input options: they must precede `-i`. One
 * decoder thread is enough for subtitle streams and avoids competing with the
 * concurrent extractions sharing the heavy-subprocess budget.
 */
export function buildWebVttBatchExtractionArgs(
	mediaFilePath: string,
	outputs: readonly WebVttExtractionOutput[],
	formatName?: string | null,
): string[] {
	const probeBudget = probeBudgetForFormat(formatName ?? containerNameForPath(mediaFilePath));
	const args = [
		"-nostdin",
		"-loglevel",
		"error",
		"-y",
		"-analyzeduration",
		probeBudget.analyzeduration,
		"-probesize",
		probeBudget.probesize,
		"-threads",
		"1",
		...FFMPEG_FILE_INPUT_ARGS,
		"-i",
		mediaFilePath,
	];

	for (const output of outputs) {
		args.push("-map", `0:${output.streamIndex}`, "-f", "webvtt", output.outputFilePath);
	}

	return args;
}

export function buildWebVttExtractionArgs(
	mediaFilePath: string,
	streamIndex: number,
	outputFilePath: string,
	formatName?: string | null,
): string[] {
	return buildWebVttBatchExtractionArgs(mediaFilePath, [{ streamIndex, outputFilePath }], formatName);
}
