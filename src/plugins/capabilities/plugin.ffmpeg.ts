import { join } from "node:path";
import type {
	ExtractedFrame,
	ExtractedSprite,
	FrameExtractionRequest,
	FrameImageFormat,
	SpriteExtractionRequest,
} from "@reelvault/sdk/plugin";
import { file } from "bun";
import { serverConfig } from "@/config/server/server.config";
import { FFMPEG_TIMEOUT_MS } from "@/config/server/server.constants";
import { systemResourcesService } from "@/config/system-resources.service";
import { parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { getEffectiveHwaccel } from "@/integrations/ffmpeg/capabilities/ffmpeg.capabilities";
import { hardwareDecodeArgs } from "@/integrations/ffmpeg/capabilities/hwaccel.utils";
import { ffMpegService } from "@/integrations/ffmpeg/ffmpeg.service";
import {
	buildFrameExtractionCommand,
	buildSingleFrameExtractionCommand,
	buildSpriteTileCommand,
} from "@/integrations/ffmpeg/output/ffmpeg.frame-extract";
import { pluginMediaData } from "@/services/plugins/plugin-data.service";
import { createSemaphore, mapConcurrent } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createDirectory, deleteTemporaryDirectory } from "@/utils/filesystem/directory.utils";
import { deleteFile, fileExists } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { clamp } from "@/utils/math/math.utils";
import { hardenAnalyseArgs, processFailureDetail } from "./ffmpeg/analyse-args.hardener";
import { assertFrameExtractionRequest, assertSpriteExtractionRequest, contentTypeFor } from "./ffmpeg/request-validation.guard";

class PluginFfmpegService {
	readonly serviceName = "PluginFfmpegService";
	readonly logger = createLogger("PluginFfmpegService");

	/**
	 * Plugin-triggered ffmpeg analyses share the machine with playback transcoding —
	 * a batch plugin must not be able to spawn an unbounded number of ffmpeg
	 * processes, so concurrent runAnalyse calls wait on this semaphore.
	 */
	private readonly analyseSemaphore = createSemaphore(() => clamp(Math.ceil(systemResourcesService.getMetrics().capacity / 2), 1, 4));

	/**
	 * Generic ffmpeg run for analysis-type jobs (loudnorm passes, scene detection…).
	 * Args are passed file-level (spawn array, no shell); plugins never see stdout
	 * — they get the exit code and the stderr tail they need to parse results from.
	 *
	 * Hardening: network protocols are stripped (no SSRF via `-i http://…`), the
	 * raw-copy `data` muxer is rejected (no arbitrary file reads), options outside
	 * the allow-list are refused, every input must be a file inside a library or a
	 * server-managed directory, and every output must stay inside server-managed
	 * directories.
	 */
	async runAnalyse(
		args: string[],
		options?: {
			timeoutMs?: number | undefined;
			captureStdout?: boolean | undefined;
			maxStdoutBytes?: number | undefined;
			useHardwareDecode?: boolean | undefined;
		},
	): Promise<{ exitCode: number; stderr: string; stdout?: Uint8Array }> {
		const timeoutMs = clamp(options?.timeoutMs ?? FFMPEG_TIMEOUT_MS, 1_000, FFMPEG_TIMEOUT_MS);
		const safeArgs = await hardenAnalyseArgs(args, options?.useHardwareDecode === true);

		return await this.analyseSemaphore.run(async () => {
			const result = await ffMpegService.runToCompletion(safeArgs, {
				timeoutMs,
				stdout: options?.captureStdout ? "pipe" : "ignore",
				maxOutputBytes: options?.maxStdoutBytes,
			});

			return {
				exitCode: result.exitCode ?? -1,
				stderr: result.stderr,
				...(options?.captureStdout ? { stdout: result.stdout } : {}),
			};
		});
	}

	async extractFrame(request: FrameExtractionRequest): Promise<ExtractedFrame> {
		assertFrameExtractionRequest(request);
		const mediaFile = await this.requireMediaFile(request.mediaFileId);

		const tempDir = serverConfig.paths.transcodeTmp;
		await createDirectory(tempDir);
		const format = request.format ?? "webp";
		const tempFilePath = join(tempDir, `frame_${crypto.randomUUID()}.${format}`);
		const hwDecodeArgs = hardwareDecodeArgs(getEffectiveHwaccel());

		try {
			const content = await this.runFfmpeg(
				buildFrameExtractionCommand(mediaFile.filePath, request, tempFilePath, hwDecodeArgs),
				request.mediaFileId,
				"frame",
				tempFilePath,
				hwDecodeArgs.length > 0 ? buildFrameExtractionCommand(mediaFile.filePath, request, tempFilePath) : undefined,
			);

			return { content, contentType: contentTypeFor(format) };
		} catch (error) {
			await deleteFile(tempFilePath);
			throw error;
		}
	}

	async extractSprite(request: SpriteExtractionRequest): Promise<ExtractedSprite> {
		assertSpriteExtractionRequest(request);
		// awaits: sequential — the media file is checked before its sprite environment is prepared
		const mediaFile = await this.requireMediaFile(request.mediaFileId);
		const { framesDir, spriteOutputPath, format, ext, hwDecodeArgs } = await this.prepareSpriteEnvironment(request);

		try {
			// awaits: sequential — the frames are extracted before the sprite tile is assembled from them
			await this.extractSpriteFrames(mediaFile.filePath, request, framesDir, ext, hwDecodeArgs);
			const { columns, rows } = await this.assembleSpriteTile(framesDir, request, ext, format, spriteOutputPath);

			return await this.readSpriteOutput(spriteOutputPath, format, request, columns, rows);
		} catch (error) {
			await deleteFile(spriteOutputPath);
			throw error;
		} finally {
			await deleteTemporaryDirectory(framesDir);
		}
	}

	private async prepareSpriteEnvironment(request: SpriteExtractionRequest) {
		const tempBaseDir = serverConfig.paths.transcodeTmp;
		await createDirectory(tempBaseDir);

		const buildId = crypto.randomUUID();
		const framesDir = join(tempBaseDir, `sprite_frames_${buildId}`);
		await createDirectory(framesDir);

		const format = request.format ?? "webp";
		const ext = format === "webp" ? "webp" : "jpg";
		const spriteOutputPath = join(tempBaseDir, `sprite_${buildId}.${ext}`);
		const hwaccel = getEffectiveHwaccel();
		const hwDecodeArgs = hardwareDecodeArgs(hwaccel);
		if (hwDecodeArgs.length > 0) {
			this.logger.debug("Extracting sprite frames with hardware decode", {
				mediaFileId: request.mediaFileId,
				frames: request.timeMs.length,
				hwaccel: hwaccel.type,
			});
		}

		return { framesDir, spriteOutputPath, format, ext, hwDecodeArgs };
	}

	private async extractSpriteFrames(
		filePath: string,
		request: SpriteExtractionRequest,
		framesDir: string,
		ext: string,
		hwDecodeArgs: string[],
	): Promise<void> {
		await mapConcurrent(request.timeMs, systemResourcesService.getHeavySubprocessConcurrency(), async (timeMs, index) => {
			const paddedIndex = String(index).padStart(4, "0");
			const framePath = join(framesDir, `frame_${paddedIndex}.${ext}`);
			const frameInput = {
				inputPath: filePath,
				timeMs,
				width: request.width,
				height: request.height,
				format: request.format ?? "webp",
				outputPath: framePath,
			};
			const frameCmd = buildSingleFrameExtractionCommand({ ...frameInput, hwDecodeArgs });
			const softwareFrameCmd = hwDecodeArgs.length > 0 ? buildSingleFrameExtractionCommand(frameInput) : undefined;
			const result = await this.runWithHwFallback(frameCmd, softwareFrameCmd, (exitCode) =>
				this.logger.warn("HW decode failed for sprite frame — retrying with software decode", {
					mediaFileId: request.mediaFileId,
					timeMs,
					exitCode,
				}),
			);

			if (result.exitCode !== 0) {
				throw this.spriteProcessFailure(
					"FFmpeg frame extraction failed during sprite build",
					result.stderr,
					result.exitCode,
					"FFmpeg process",
					{
						mediaFileId: request.mediaFileId,
						timeMs,
					},
				);
			}
		});
	}

	private async assembleSpriteTile(
		framesDir: string,
		request: SpriteExtractionRequest,
		ext: string,
		format: FrameImageFormat,
		spriteOutputPath: string,
	): Promise<{ columns: number; rows: number }> {
		const columns = Math.min(request.columns, request.timeMs.length);
		const rows = Math.ceil(request.timeMs.length / columns);
		const framesPattern = join(framesDir, `frame_%04d.${ext}`);
		const tileCmd = buildSpriteTileCommand(framesPattern, columns, rows, format, spriteOutputPath);

		const { exitCode: tileExitCode, stderr: tileStderr } = await ffMpegService.runToCompletion(tileCmd, {
			timeoutMs: FFMPEG_TIMEOUT_MS,
			maxOutputBytes: serverConfig.plugins.ffmpeg.maxOutputBytes,
		});
		if (tileExitCode !== 0) {
			throw this.spriteProcessFailure("FFmpeg sprite tile failed", tileStderr, tileExitCode, "FFmpeg tile process", {
				mediaFileId: request.mediaFileId,
			});
		}

		return { columns, rows };
	}

	/** Logs a failed sprite ffmpeg process with its stderr and returns the error that fails the request. */
	private spriteProcessFailure(
		message: string,
		stderr: string | null,
		exitCode: number | null,
		label: string,
		context: Record<string, unknown>,
	): DomainError {
		this.logger.error(message, new Error(processFailureDetail(stderr, exitCode, label)), { ...context, exitCode });

		return new DomainError("internal", "FFmpeg sprite extraction failed", { code: "plugin.ffmpeg.process_failed" });
	}

	private async readSpriteOutput(
		spriteOutputPath: string,
		format: FrameImageFormat,
		request: SpriteExtractionRequest,
		columns: number,
		rows: number,
	): Promise<ExtractedSprite> {
		const content = await this.readBoundedOutputFile(spriteOutputPath, "sprite");

		return {
			content,
			contentType: contentTypeFor(format),
			frameWidth: request.width,
			frameHeight: request.height,
			columns,
			rows,
		};
	}

	private async requireMediaFile(mediaFileId: string) {
		const mediaFile = await pluginMediaData.findByPrimaryId({
			primaryId: mediaFileId,
			fields: parseFields({ fields: "id,filePath" }),
		});
		if (!(mediaFile && (await fileExists(mediaFile.filePath)))) {
			throw new DomainError("not_found", `Media file ${mediaFileId} is unavailable`, { code: "plugin.ffmpeg.media_not_found" });
		}

		return mediaFile;
	}

	/**
	 * Runs the primary ffmpeg command and, when it fails and software-decode
	 * fallback args are available, logs `onFallback` and retries once with them.
	 */
	private async runWithHwFallback(
		primaryArgs: string[],
		fallbackArgs: string[] | undefined,
		onFallback: (exitCode: number | null) => void,
	): Promise<{ exitCode: number | null; stderr: string }> {
		const result = await ffMpegService.runToCompletion(primaryArgs, {
			timeoutMs: FFMPEG_TIMEOUT_MS,
			maxOutputBytes: serverConfig.plugins.ffmpeg.maxOutputBytes,
		});
		if (result.exitCode === 0 || !fallbackArgs) return result;

		onFallback(result.exitCode);

		return await ffMpegService.runToCompletion(fallbackArgs, {
			timeoutMs: FFMPEG_TIMEOUT_MS,
			maxOutputBytes: serverConfig.plugins.ffmpeg.maxOutputBytes,
		});
	}

	/**
	 * Runs an ffmpeg command to completion and returns its output file, validated to be a
	 * non-empty image within size limits. When `softwareFallbackArgs` is provided and the
	 * first run fails, it is retried once with those args (software decode).
	 */
	private async runFfmpeg(
		args: string[],
		mediaFileId: string,
		label: "frame",
		tempFilePath: string,
		softwareFallbackArgs?: string[],
	): Promise<Uint8Array> {
		const { exitCode, stderr } = await this.runWithHwFallback(args, softwareFallbackArgs, (failedExitCode) =>
			this.logger.warn("HW decode failed — retrying frame extraction with software decode", {
				mediaFileId,
				exitCode: failedExitCode,
			}),
		);

		if (exitCode !== 0) {
			await deleteFile(tempFilePath);
			// A null exitCode means the process was killed by a signal — surface it as -1.
			const exitCodeValue: number = exitCode ?? -1;
			this.logger.error(
				`FFmpeg ${label} extraction failed`,
				new Error(typeof stderr === "string" ? stderr : `FFmpeg process exited with code ${exitCodeValue}`),
				{
					mediaFileId,
					exitCode,
				},
			);
			throw new DomainError("internal", `FFmpeg ${label} extraction failed`, { code: "plugin.ffmpeg.process_failed" });
		}

		return await this.readBoundedOutputFile(tempFilePath, label);
	}

	/**
	 * Reads an ffmpeg output file into memory only after checking it is a
	 * non-empty image within the size cap, then removes the temp file so no
	 * bytes leak into the transcode temp dir. Frame and sprite extraction share
	 * this rule so the two paths cannot drift apart.
	 */
	private async readBoundedOutputFile(path: string, label: string): Promise<Uint8Array> {
		const output = file(path);
		const size = output.size;
		if (size === 0 || size > serverConfig.plugins.ffmpeg.maxOutputBytes) {
			await deleteFile(path);
			throw new DomainError("internal", `FFmpeg returned an invalid ${label} size`, { code: "plugin.ffmpeg.invalid_output" });
		}

		const bytes = new Uint8Array(await output.arrayBuffer());
		await deleteFile(path);

		return bytes;
	}
}

export const pluginFfmpegService = new PluginFfmpegService();
