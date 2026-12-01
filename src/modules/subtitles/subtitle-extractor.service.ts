import { rename } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { file } from "bun";
import { serverConfig } from "@/config/server/server.config";
import { FFMPEG_TIMEOUT_MS, FS_STAT_TIMEOUT_MS } from "@/config/server/server.constants";
import { systemResourcesService } from "@/config/system-resources.service";
import { ffMpegService } from "@/integrations/ffmpeg/ffmpeg.service";
import { adoptCachedSubtitleVtt, writeSubtitleCacheManifest } from "@/services/subtitles/subtitle-cache.service";
import { resolveSubtitleStorageMode } from "@/services/subtitles/subtitle-storage.service";
import { throwIfAborted } from "@/utils/cancellation.utils";
import { createDirectory } from "@/utils/directory.utils";
import { createTempPath, deleteFile, fileExists } from "@/utils/file.utils";
import { createLogger } from "@/utils/logger.utils";
import { createInFlightCache } from "@/utils/memory.cache";
import { createSemaphore, detachCatching, withTimeout } from "@/utils/promise.utils";
import { buildWebVttBatchExtractionArgs } from "./extract/ffmpeg-args.builder";
import type { SubtitleContent } from "./subtitle-content.resolver";
import { subtitleVttPath } from "./subtitle-path.utils";
import { type SubtitleManifestRendition, subtitleVttPathFor } from "./subtitle-storage.utils";

interface FfmpegRunResult {
	exitCode: number | null;
	stderr: string;
}

interface ServiceDependencies {
	runFfmpeg: (args: string[], signal?: AbortSignal) => Promise<FfmpegRunResult>;
	mediaFileExists: (path: string) => Promise<boolean>;
	subtitlesPath: () => string;
	getConcurrency: () => number;
	/** Path policy; omitted by tests that pin the legacy cache directory. */
	vttPath?: (mediaFilePath: string, subtitleId: string) => Promise<string>;
}

const defaultDependencies: ServiceDependencies = {
	// A stalled decode on a dead mount must not hold the extraction permit forever.
	runFfmpeg: (args, signal) =>
		ffMpegService.runToCompletion(args, { timeoutMs: systemResourcesService.scaledTimeoutMs(FFMPEG_TIMEOUT_MS), signal }),
	mediaFileExists: (path) => fileExists(path),
	subtitlesPath: () => serverConfig.paths.subtitles,
	getConcurrency: () => systemResourcesService.getHeavySubprocessConcurrency(),
	vttPath: async (mediaFilePath, subtitleId) =>
		subtitleVttPathFor(await resolveSubtitleStorageMode(mediaFilePath), mediaFilePath, subtitleId),
};

export interface SubtitleExtractionTrack {
	subtitleId: string;
	streamIndex: number;
}

/** Per-output outcome: one failed stream never discards the streams written beside it. */
export interface SubtitleExtractionResult {
	subtitleId: string;
	status: "extracted" | "failed";
	content: SubtitleContent | null;
}

function failedExtraction(subtitleId: string): SubtitleExtractionResult {
	return { subtitleId, status: "failed", content: null };
}

export class SubtitleExtractorService {
	readonly serviceName = "SubtitleExtractorService";
	readonly logger = createLogger("SubtitleExtractorService");

	private readonly dependencies: ServiceDependencies;
	private readonly inFlightExtractions = createInFlightCache<SubtitleContent | null>();
	// Each extraction spawns an FFmpeg — concurrency derives from measured CPU capacity.
	private readonly extractionSemaphore = createSemaphore(() => this.dependencies.getConcurrency());

	constructor(dependencies: ServiceDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	private async cachePathFor(mediaFilePath: string, subtitleId: string): Promise<string> {
		if (this.dependencies.vttPath) return await this.dependencies.vttPath(mediaFilePath, subtitleId);

		return subtitleVttPath(this.dependencies.subtitlesPath(), subtitleId);
	}

	async extractToVtt(
		subtitleId: string,
		mediaFilePath: string,
		streamIndex: number | null | undefined,
		signal?: AbortSignal,
	): Promise<SubtitleContent | null> {
		throwIfAborted(signal);

		if (typeof streamIndex !== "number" || streamIndex < 0) {
			this.logger.warn("Invalid stream index for embedded subtitle extraction", { subtitleId, streamIndex });

			return null;
		}

		const results = await this.extractBatchToVtt(mediaFilePath, [{ subtitleId, streamIndex }], signal);

		return results[0]?.content ?? null;
	}

	/**
	 * Demux one media file once for all of its text tracks. Each track keeps its
	 * own cache path, temp output and in-flight promise, so a failed output is
	 * reported only for that subtitle and concurrent callers still dedupe.
	 */
	async extractBatchToVtt(
		mediaFilePath: string,
		tracks: readonly SubtitleExtractionTrack[],
		signal?: AbortSignal,
	): Promise<SubtitleExtractionResult[]> {
		throwIfAborted(signal);
		if (tracks.length === 0) return [];

		if (!(await this.dependencies.mediaFileExists(mediaFilePath))) {
			this.logger.warn("Media file does not exist for subtitle extraction", { mediaFilePath });

			return tracks.map((track) => failedExtraction(track.subtitleId));
		}

		const cachedResults = new Map<string, SubtitleExtractionResult>();
		const waits = new Map<string, Promise<SubtitleContent | null>>();
		const resolvers = new Map<string, (content: SubtitleContent | null) => void>();
		const toExtract: SubtitleExtractionTrack[] = [];

		for (const track of tracks) {
			if (typeof track.streamIndex !== "number" || track.streamIndex < 0) {
				this.logger.warn("Invalid stream index for embedded subtitle extraction", {
					subtitleId: track.subtitleId,
					streamIndex: track.streamIndex,
				});
				cachedResults.set(track.subtitleId, failedExtraction(track.subtitleId));
				continue;
			}

			const adoptedPath = await adoptCachedSubtitleVtt({
				mediaFilePath,
				streamIndex: track.streamIndex,
				subtitleId: track.subtitleId,
			});
			const cacheFilePath = adoptedPath ?? (await this.cachePathFor(mediaFilePath, track.subtitleId));
			if (adoptedPath || (await fileExists(cacheFilePath))) {
				cachedResults.set(track.subtitleId, {
					subtitleId: track.subtitleId,
					status: "extracted",
					content: { contentType: "text/vtt", file: file(cacheFilePath) },
				});
				continue;
			}

			const inFlight = this.inFlightExtractions.peekPending(track.subtitleId);
			if (inFlight) {
				waits.set(track.subtitleId, inFlight);
				continue;
			}

			let resolve!: (content: SubtitleContent | null) => void;
			const pending = new Promise<SubtitleContent | null>((_resolve) => {
				resolve = _resolve;
			});
			detachCatching(
				this.inFlightExtractions.getOrRun(track.subtitleId, () => pending),
				() => {
					// The per-track result below reports extraction failures.
				},
			);
			waits.set(track.subtitleId, pending);
			resolvers.set(track.subtitleId, resolve);
			toExtract.push(track);
		}

		if (toExtract.length > 0) {
			let extracted: Map<string, SubtitleExtractionResult>;
			try {
				extracted = await this.extractionSemaphore.run(async () => await this.runBatchExtraction(mediaFilePath, toExtract, signal));
			} catch (error) {
				this.logger.error("Error during subtitle extraction", error, { mediaFilePath });
				extracted = new Map(toExtract.map((track) => [track.subtitleId, failedExtraction(track.subtitleId)]));
			}

			for (const track of toExtract) {
				resolvers.get(track.subtitleId)?.(extracted.get(track.subtitleId)?.content ?? null);
			}
		}

		return await Promise.all(
			tracks.map(async (track) => {
				const cached = cachedResults.get(track.subtitleId);
				if (cached) return cached;

				const content = await waits.get(track.subtitleId);

				return content ? { subtitleId: track.subtitleId, status: "extracted" as const, content } : failedExtraction(track.subtitleId);
			}),
		);
	}

	private async runBatchExtraction(
		mediaFilePath: string,
		tracks: readonly SubtitleExtractionTrack[],
		signal?: AbortSignal,
	): Promise<Map<string, SubtitleExtractionResult>> {
		const outputs = await Promise.all(
			tracks.map(async (track) => {
				const cacheFilePath = await this.cachePathFor(mediaFilePath, track.subtitleId);

				return { track, cacheFilePath, tempFilePath: createTempPath(cacheFilePath, ".tmp") };
			}),
		);
		const results = new Map<string, SubtitleExtractionResult>();

		try {
			// awaits: sequential — the output directory exists before ffmpeg writes into it
			await createDirectory(dirname(outputs[0]?.cacheFilePath ?? this.dependencies.subtitlesPath()));
			const runResult = await this.dependencies.runFfmpeg(
				buildWebVttBatchExtractionArgs(
					mediaFilePath,
					outputs.map((output) => ({ streamIndex: output.track.streamIndex, outputFilePath: output.tempFilePath })),
				),
				signal,
			);

			if (runResult.exitCode !== 0) {
				this.logger.error("FFmpeg failed to extract subtitle streams", new Error(runResult.stderr), {
					mediaFilePath,
					streamIndexes: tracks.map((track) => track.streamIndex),
					stderr: runResult.stderr,
				});
			}

			for (const output of outputs) {
				if (!(await fileExists(output.tempFilePath))) {
					results.set(output.track.subtitleId, failedExtraction(output.track.subtitleId));
					continue;
				}

				await rename(output.tempFilePath, output.cacheFilePath);
				results.set(output.track.subtitleId, {
					subtitleId: output.track.subtitleId,
					status: "extracted",
					content: { contentType: "text/vtt", file: file(output.cacheFilePath) },
				});
			}

			if (this.dependencies.vttPath) {
				const renditions: SubtitleManifestRendition[] = [];
				for (const output of outputs) {
					if (results.get(output.track.subtitleId)?.status !== "extracted") continue;
					renditions.push({
						subtitleId: output.track.subtitleId,
						streamIndex: output.track.streamIndex,
						fileName: basename(output.cacheFilePath),
					});
				}
				if (renditions.length > 0) await writeSubtitleCacheManifest(mediaFilePath, renditions);
			}
		} catch (error) {
			this.logger.error("Error during batched subtitle extraction", error, { mediaFilePath });

			for (const output of outputs) results.set(output.track.subtitleId, failedExtraction(output.track.subtitleId));
		} finally {
			for (const output of outputs) await deleteFile(output.tempFilePath);
		}

		return results;
	}

	/**
	 * Resolves once an in-flight extraction for this subtitle settles (delete
	 * coordination). Bounded: a delete must not hang forever on an extraction
	 * that the FFmpeg deadline failed to settle; the orphan sweep removes a VTT
	 * that arrives after the row is gone.
	 */
	async waitForInFlight(subtitleId: string): Promise<void> {
		const pending = this.inFlightExtractions.peekPending(subtitleId);
		if (!pending) return;

		try {
			await withTimeout(
				pending,
				systemResourcesService.scaledTimeoutMs(FFMPEG_TIMEOUT_MS + FS_STAT_TIMEOUT_MS),
				`subtitle extraction ${subtitleId}`,
			);
		} catch (error) {
			this.logger.warn("In-flight subtitle extraction did not settle before the coordination deadline", { subtitleId, error });
		}
	}
}

export const subtitleExtractorService = new SubtitleExtractorService();
