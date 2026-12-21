import type { TranscodeConfig } from "@reelvault/sdk/common";
import type { Subprocess } from "bun";

import { supportsReadrateInitialBurst } from "@/integrations/ffmpeg/capabilities/ffmpeg.capabilities";
import { ffMpegService } from "@/integrations/ffmpeg/ffmpeg.service";
import { buildHlsOutputPath, segmentStartNumber } from "@/integrations/ffmpeg/output/ffmpeg.hls-muxer";
import { ffmpegProcessTracker } from "@/integrations/ffmpeg/process/ffmpeg.process-tracker";
import { probeBudgetForFormat } from "@/integrations/ffprobe/ffprobe.probe-budgets";
import type { ProbeBudget } from "@/integrations/ffprobe/ffprobe.types";
import { transcodeProgressMonitor } from "@/modules/streaming/runtime/transcode-progress.monitor";
import type { StreamingStrategy, StreamStartInput } from "@/modules/streaming/streaming.types";
import { PLAYLIST_FILE_NAME, SEGMENT_OUTPUT_PATTERN } from "@/modules/streaming/utils/segment-name.utils";
import { detach } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { fileExists } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { isNullish } from "@/utils/types/type.utils";

/**
 * Floor for how far ahead of playback ffmpeg may read before `-readrate 1`
 * paces it to realtime. At least the typical client buffer, so the first
 * playlist and seeks still start at full speed, while the temp directory grows
 * with watched time instead of receiving the whole file up front (the
 * inactivity reaper, not pacing, stops an abandoned session; a paused but
 * alive client still fills at 1x). Without pacing a 21-minute remux wrote all
 * 402 MiB in under a second.
 */
const INITIAL_READ_BURST_SECONDS = 30;

/**
 * Shared plumbing for streaming strategies: the ffmpeg builder chain, progress
 * monitoring, exit logging and the playlist output path. Subclasses only build
 * their own input/output arguments.
 */
export abstract class BaseStreamingStrategy implements StreamingStrategy {
	readonly logger: ReturnType<typeof createLogger>;
	protected readonly config: TranscodeConfig;

	constructor(config: TranscodeConfig) {
		this.config = config;
		this.logger = createLogger(new.target.name);
	}

	abstract startSession(input: StreamStartInput): Promise<Subprocess>;

	/** `-ss` before `-i` for a session that starts past zero; a session from zero takes no seek args. */
	protected inputSeekArgs(startTime: number, extraArgs: readonly string[] = []): string[] {
		return startTime > 0 ? ["-ss", startTime.toString(), ...extraArgs] : [];
	}

	/**
	 * Input pacing: read at realtime after an initial burst. An input option
	 * (before `-i`), so it limits how far ffmpeg reads ahead of the client
	 * instead of how fast it can encode. The process still runs to EOF, so the
	 * EVENT playlist gets no premature ENDLIST.
	 *
	 * `-readrate_initial_burst` is FFmpeg 6.1+: an older build rejects the option
	 * and the input never opens. Without the burst, plain `-readrate 1` would
	 * hold the first segment back by a full segment, so those builds keep the
	 * old unpaced behavior instead.
	 */
	protected inputPacingArgs(): string[] {
		if (!supportsReadrateInitialBurst()) return [];

		// The waiter targets a two-segment cushion; with a long configured segment
		// duration (up to 30 s) that exceeds the floor, so the burst follows it.
		const burstSeconds = Math.max(INITIAL_READ_BURST_SECONDS, this.config.hlsSegmentDuration * 2);

		return ["-readrate", "1", "-readrate_initial_burst", `${burstSeconds}`];
	}

	/** Refuses to start when the input disappeared between selection and spawn. */
	protected async assertInputExists(inputPath: string): Promise<void> {
		if (!(await fileExists(inputPath))) {
			throw new DomainError("not_found", `Input file does not exist: ${inputPath}`, { code: "media_file.missing" });
		}
	}

	/** Session prelude shared by every strategy: refuse a vanished input, then resolve the segment output. */
	protected async prepareSession(
		inputPath: string,
		outputDir: string,
		startTime: number,
	): Promise<{ segmentPattern: string; startNumber: number }> {
		await this.assertInputExists(inputPath);

		return {
			segmentPattern: buildHlsOutputPath(outputDir, SEGMENT_OUTPUT_PATTERN),
			startNumber: segmentStartNumber(startTime, this.config),
		};
	}

	/** `-analyzeduration`/`-probesize` input flags sized by container format, unless a retry supplies FULL budgets. */
	protected buildProbeInputArgs(formatName: string | null | undefined, probeBudget?: ProbeBudget): string[] {
		const budget = probeBudget ?? probeBudgetForFormat(formatName);

		return ["-analyzeduration", budget.analyzeduration, "-probesize", budget.probesize];
	}

	protected runSession({
		sessionId,
		inputPath,
		outputDir,
		mode,
		inputArgs,
		outputArgs,
		errorLogMessage,
		operationId,
	}: {
		sessionId: string;
		inputPath: string;
		outputDir: string;
		mode: "direct-stream" | "transcode";
		inputArgs: string[];
		outputArgs: string[];
		errorLogMessage: string;
		operationId?: string | undefined;
	}): Subprocess {
		// Held so the exit callback can hand the monitor the exact process: an exit
		// from a replaced process must not close the operation of a newer one.
		const handle: { process?: Subprocess } = {};
		const builder = ffMpegService.create().inputArgs(inputArgs).input(inputPath).outputArgs(outputArgs);

		if (mode === "direct-stream") {
			// A `-c copy` remux has no encoder progress to monitor. The operation
			// still opens and closes through the process-attached/exit callbacks.
			builder.withoutStats();
		} else {
			builder.onProgress((progress) => {
				// The synchronous check records the session position and avoids a
				// detached promise for lines the throttle would drop anyway; its
				// parsed values are threaded into the write so the line parses once.
				const due = transcodeProgressMonitor.shouldWriteProgress(sessionId, progress);
				if (!due) return;

				detach(transcodeProgressMonitor.onFfmpegProgress(sessionId, progress, due));
			});
		}

		const subprocess = builder
			// The worker operation id is what diagnostics/admin show; fall back to
			// the session id only for sessions without an operation.
			.withOperationLog({ operationId: operationId ?? sessionId, mode, inputPath })
			.purpose("streaming")
			.label(sessionId)
			.onError((err) => {
				// During a graceful stop ffmpeg reports broken pipes / unwritable
				// outputs on stderr — noise unless the process died for real.
				if (ffmpegProcessTracker.isIntentionalKill(sessionId))
					this.logger.debug("FFmpeg reported stderr error during intentional stop", { sessionId });
				else this.logger.error(errorLogMessage, err, { sessionId });
			})
			.onExit((process, exitCode, signalCode, error) => {
				const intentional = ffmpegProcessTracker.isIntentionalKill(sessionId);
				ffmpegProcessTracker.clearIntentionalKill(sessionId);
				const stderrTail = ffmpegProcessTracker.getStderrTail(process);

				if (exitCode === 0) this.logger.debug("FFmpeg process completed successfully", { sessionId, mode });
				else if (intentional) this.logger.debug("FFmpeg process stopped", { sessionId, mode, exitCode, signalCode, intentional });
				else if (isNullish(signalCode)) this.logger.error("FFmpeg process exited with error", error, { sessionId, exitCode, stderrTail });
				else this.logger.error("FFmpeg process killed", error, { sessionId, mode, exitCode, signalCode, stderrTail });

				detach(transcodeProgressMonitor.onFfmpegExit(sessionId, exitCode, signalCode, handle.process));
			})
			.run(buildHlsOutputPath(outputDir, PLAYLIST_FILE_NAME));
		handle.process = subprocess;

		return subprocess;
	}
}
