import { rename } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { file } from "bun";

import type { SubtitleStorageMode } from "@/config/definitions/streaming.definitions";
import { serverConfig } from "@/config/server/server.config";
import { FFMPEG_TIMEOUT_MS, FS_STAT_TIMEOUT_MS } from "@/config/server/server.constants";
import { systemResourcesService } from "@/config/system-resources.service";
import { ffMpegService } from "@/integrations/ffmpeg/ffmpeg.service";
import type { SubtitleContent } from "@/modules/subtitles/content/subtitle-content.resolver";
import { subtitleVttPath } from "@/modules/subtitles/files/subtitle-path.utils";
import type { SubtitleManifestRendition } from "@/modules/subtitles/files/subtitle-storage.utils";
import { detectSubtitleText } from "@/modules/subtitles/files/subtitle-upload.utils";
import {
	adoptCachedSubtitleVttFromContext,
	createSubtitleAdoptionContext,
	type SubtitleAdoptionContext,
	type SubtitleManifestContext,
	writeSubtitleCacheManifest,
} from "@/services/subtitles/subtitle-cache.service";
import { resolveSubtitleStorageMode } from "@/services/subtitles/subtitle-storage.service";
import { CancellationError, throwIfAborted } from "@/utils/async/cancellation.utils";
import { createSemaphore, detachCatching, withTimeout } from "@/utils/async/promise.utils";
import { RecurringTimer } from "@/utils/async/recurring-timer.utils";
import { MIB } from "@/utils/bytes/bytes.utils";
import { createInFlightCache } from "@/utils/cache/memory.cache";
import { createDirectory } from "@/utils/filesystem/directory.utils";
import { boundedFileExists, createTempPath, deleteFile, getFileStats } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import { buildWebVttBatchExtractionArgs } from "./ffmpeg-args.builder";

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
	vttPath?: ((mediaFilePath: string, subtitleId: string) => Promise<string>) | undefined;
	/** Storage-mode policy resolved once per batch; the production default below supplies it. */
	resolveStorageMode?: ((mediaFilePath: string) => Promise<SubtitleStorageMode>) | undefined;
	/** Hard cap on one extracted rendition; omitted outside tests, the production default below applies. */
	maxOutputBytesPerStream?: number | undefined;
	/** Hard cap on every rendition of one media file together; omitted outside tests. */
	maxOutputBytesPerFile?: number | undefined;
}

const defaultDependencies: ServiceDependencies = {
	// A stalled decode on a dead mount must not hold the extraction permit forever.
	// Extraction writes WebVTT files; nothing reads the child's stdout, so it is
	// discarded instead of piped and buffered for the whole run.
	runFfmpeg: (args, signal) =>
		ffMpegService.runToCompletion(args, { timeoutMs: systemResourcesService.scaledTimeoutMs(FFMPEG_TIMEOUT_MS), signal, stdout: "ignore" }),
	// The media path is a regular file when present, so a bounded exists
	// probe answers the only question asked here without a miss-side stat.
	mediaFileExists: (path) => boundedFileExists(path),
	subtitlesPath: () => serverConfig.paths.subtitles,
	getConcurrency: () => systemResourcesService.getHeavySubprocessConcurrency(),
	resolveStorageMode: resolveSubtitleStorageMode,
};

/**
 * Hard cap on one extracted WebVTT rendition. A compressed embedded track can
 * expand roughly tenfold inside the FFmpeg timeout, so without a cap a small
 * hostile Matroska file could fill the data volume during automatic
 * pre-extraction. 32 MiB is far above a feature-length text track (a few MiB
 * at most) and far below a disk-filling one.
 */
const MAX_OUTPUT_BYTES_PER_STREAM = 32 * MIB;
/** Hard cap on all renditions extracted from one media file in a single batch. */
const MAX_OUTPUT_BYTES_PER_FILE = 4 * MAX_OUTPUT_BYTES_PER_STREAM;
/** How often temp outputs are measured while FFmpeg runs, so an over-cap process is aborted promptly. */
const OUTPUT_SIZE_POLL_MS = 100;
/** Head bytes sniffed before a finished output may be promoted into the cache. */
const OUTPUT_SNIFF_BYTES = 8 * 1024;
const OUTPUT_SNIFF_DECODER = new TextDecoder();

type OutputLimitReason = "output_limit_exceeded" | "total_output_limit_exceeded";

export interface SubtitleExtractionTrack {
	subtitleId: string;
	streamIndex: number;
}

/** Per-output outcome: one failed stream never discards the streams written beside it. */
export interface SubtitleExtractionResult {
	subtitleId: string;
	status: "extracted" | "failed";
	content: SubtitleContent | null;
	/** Why a rendition failed; set only when its output exceeded a size cap. */
	reason?: OutputLimitReason | undefined;
}

/** Cancellation is expected flow (client abort, shutdown): warn without a stack; anything else is an extraction failure. */
function logExtractionError(
	logger: ReturnType<typeof createLogger>,
	error: unknown,
	cancelledMessage: string,
	failedMessage: string,
	mediaFilePath: string,
): void {
	if (error instanceof CancellationError) {
		logger.warn(cancelledMessage, { mediaFilePath });

		return;
	}

	logger.error(failedMessage, error, { mediaFilePath });
}

function failedExtraction(subtitleId: string, reason?: OutputLimitReason): SubtitleExtractionResult {
	if (reason) return { subtitleId, status: "failed", content: null, reason };

	return { subtitleId, status: "failed", content: null };
}

interface ExtractionOutput {
	track: SubtitleExtractionTrack;
	cacheFilePath: string;
	tempFilePath: string;
}

/** A track the batch loop already resolved a cache path for; the extraction run reuses it instead of resolving again. */
interface ResolvedExtractionTrack {
	track: SubtitleExtractionTrack;
	cacheFilePath: string;
}

interface ExtractionBatchContext {
	adopt: (streamIndex: number, subtitleId: string) => Promise<string | undefined>;
	cachePathFor: (subtitleId: string) => Promise<string>;
	manifestContext: () => SubtitleManifestContext;
}

/**
 * Per-file resolutions shared by every track of one batch: the adoption
 * context (source stat, path key, parsed manifests) and the storage mode are
 * each resolved at most once, lazily — an adopted or invalid track never
 * triggers the resolutions it does not need.
 */
function createExtractionBatchContext(dependencies: ServiceDependencies, mediaFilePath: string): ExtractionBatchContext {
	let adoptionContextPromise: Promise<SubtitleAdoptionContext> | undefined;
	let adoptionContext: SubtitleAdoptionContext | undefined;
	let storageModePromise: Promise<SubtitleStorageMode> | undefined;
	let storageMode: SubtitleStorageMode | undefined;
	const cachePaths = new Map<string, string>();

	const adoptionContextForBatch = async (): Promise<SubtitleAdoptionContext> => {
		adoptionContextPromise ??= createSubtitleAdoptionContext(mediaFilePath);
		adoptionContext = await adoptionContextPromise;

		return adoptionContext;
	};

	return {
		adopt: async (streamIndex, subtitleId) =>
			await adoptCachedSubtitleVttFromContext(await adoptionContextForBatch(), { mediaFilePath, streamIndex, subtitleId }),
		cachePathFor: async (subtitleId) => {
			const memoizedPath = cachePaths.get(subtitleId);
			if (memoizedPath) return memoizedPath;

			let cacheFilePath: string;
			if (dependencies.vttPath) {
				cacheFilePath = await dependencies.vttPath(mediaFilePath, subtitleId);
			} else if (dependencies.resolveStorageMode) {
				storageModePromise ??= dependencies.resolveStorageMode(mediaFilePath);
				const [mode, context] = await Promise.all([storageModePromise, adoptionContextForBatch()]);
				storageMode = mode;
				cacheFilePath = join(context.directories[mode], `${subtitleId}.vtt`);
			} else {
				cacheFilePath = subtitleVttPath(dependencies.subtitlesPath(), subtitleId);
			}
			cachePaths.set(subtitleId, cacheFilePath);

			return cacheFilePath;
		},
		manifestContext: () => {
			if (!adoptionContext) return {};

			return { storageMode, source: adoptionContext.source, pathKey: adoptionContext.pathKey };
		},
	};
}

/** Sizes of the temp outputs right now; a not-yet-created output measures zero. */
async function tempOutputSizes(tempFilePaths: readonly string[]): Promise<number[]> {
	return await Promise.all(tempFilePaths.map(async (tempFilePath) => (await getFileStats(tempFilePath))?.size ?? 0));
}

/** The cap a set of temp outputs has already crossed, per-stream taking precedence over the total. */
function outputLimitReason(sizes: readonly number[], maxBytesPerStream: number, maxBytesPerFile: number): OutputLimitReason | undefined {
	if (sizes.some((size) => size > maxBytesPerStream)) return "output_limit_exceeded";

	let totalBytes = 0;
	for (const size of sizes) totalBytes += size;
	if (totalBytes > maxBytesPerFile) return "total_output_limit_exceeded";

	return undefined;
}

export class SubtitleExtractorService {
	readonly serviceName = "SubtitleExtractorService";
	readonly logger = createLogger("SubtitleExtractorService");

	private readonly dependencies: ServiceDependencies;
	private readonly inFlightExtractions = createInFlightCache<SubtitleExtractionResult>();
	// Each extraction spawns an FFmpeg — concurrency derives from measured CPU capacity.
	private readonly extractionSemaphore = createSemaphore(() => this.dependencies.getConcurrency());

	constructor(dependencies: ServiceDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	async extractToVtt(
		subtitleId: string,
		mediaFilePath: string,
		streamIndex: number | null | undefined,
		signal?: AbortSignal,
	): Promise<SubtitleContent | null> {
		throwIfAborted(signal);

		if (typeof streamIndex !== "number" || !Number.isInteger(streamIndex) || streamIndex < 0) {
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
		const waits = new Map<string, Promise<SubtitleExtractionResult>>();
		const resolvers = new Map<string, (result: SubtitleExtractionResult) => void>();
		const toExtract: ResolvedExtractionTrack[] = [];
		const batch = createExtractionBatchContext(this.dependencies, mediaFilePath);

		for (const track of tracks) {
			if (!Number.isInteger(track.streamIndex) || track.streamIndex < 0) {
				this.logger.warn("Invalid stream index for embedded subtitle extraction", {
					subtitleId: track.subtitleId,
					streamIndex: track.streamIndex,
				});
				cachedResults.set(track.subtitleId, failedExtraction(track.subtitleId));
				continue;
			}

			const adoptedPath = await batch.adopt(track.streamIndex, track.subtitleId);
			const cacheFilePath = adoptedPath ?? (await batch.cachePathFor(track.subtitleId));
			if (adoptedPath || (await boundedFileExists(cacheFilePath))) {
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

			let resolve!: (result: SubtitleExtractionResult) => void;
			const pending = new Promise<SubtitleExtractionResult>((_resolve) => {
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
			toExtract.push({ track, cacheFilePath });
		}

		if (toExtract.length > 0) {
			let extracted: Map<string, SubtitleExtractionResult>;
			try {
				extracted = await this.extractionSemaphore.run(async () => await this.runBatchExtraction(mediaFilePath, toExtract, signal, batch));
			} catch (error) {
				logExtractionError(this.logger, error, "Subtitle extraction cancelled", "Error during subtitle extraction", mediaFilePath);
				extracted = new Map(toExtract.map(({ track }) => [track.subtitleId, failedExtraction(track.subtitleId)]));
			}

			for (const { track } of toExtract) {
				resolvers.get(track.subtitleId)?.(extracted.get(track.subtitleId) ?? failedExtraction(track.subtitleId));
			}
		}

		return await Promise.all(
			tracks.map(async (track) => {
				const cached = cachedResults.get(track.subtitleId);
				if (cached) return cached;

				const result = await waits.get(track.subtitleId);

				return result ?? failedExtraction(track.subtitleId);
			}),
		);
	}

	/**
	 * Runs FFmpeg for one batch while measuring its temp outputs. Crossing a
	 * size cap aborts the run through the same signal the process runner
	 * honours, so the process is killed instead of writing unbounded output
	 * until its timeout. A run FFmpeg refuses for its own reasons still throws
	 * to the caller; only a cap abort settles here with `limitReason` set.
	 */
	private async runBoundedFfmpeg(
		mediaFilePath: string,
		outputs: readonly ExtractionOutput[],
		signal: AbortSignal | undefined,
		maxBytesPerStream: number,
		maxBytesPerFile: number,
	): Promise<{ limitReason: OutputLimitReason | undefined; runResult: FfmpegRunResult | undefined }> {
		const controller = new AbortController();
		let limitReason: OutputLimitReason | undefined;

		const forwardAbort = () => controller.abort();
		signal?.addEventListener("abort", forwardAbort, { once: true });
		if (signal?.aborted) forwardAbort();

		const tempFilePaths = outputs.map((output) => output.tempFilePath);
		const watcher = new RecurringTimer(async () => {
			if (controller.signal.aborted) return;

			try {
				const reason = outputLimitReason(await tempOutputSizes(tempFilePaths), maxBytesPerStream, maxBytesPerFile);
				if (!reason) return;

				limitReason = reason;
				controller.abort();
			} catch {
				// A stat that cannot answer this tick says nothing about the size; the next tick retries.
			}
		}, OUTPUT_SIZE_POLL_MS);
		watcher.start();

		try {
			const runResult = await this.dependencies.runFfmpeg(
				buildWebVttBatchExtractionArgs(
					mediaFilePath,
					outputs.map((output) => ({ streamIndex: output.track.streamIndex, outputFilePath: output.tempFilePath })),
				),
				controller.signal,
			);

			return { limitReason, runResult };
		} catch (error) {
			if (limitReason) return { limitReason, runResult: undefined };

			throw error;
		} finally {
			watcher.stop();
			signal?.removeEventListener("abort", forwardAbort);
		}
	}

	private async runBatchExtraction(
		mediaFilePath: string,
		resolvedTracks: readonly ResolvedExtractionTrack[],
		signal: AbortSignal | undefined,
		batch: ExtractionBatchContext,
	): Promise<Map<string, SubtitleExtractionResult>> {
		const tracks = resolvedTracks.map(({ track }) => track);
		const outputs: ExtractionOutput[] = resolvedTracks.map(({ track, cacheFilePath }) => ({
			track,
			cacheFilePath,
			tempFilePath: createTempPath(cacheFilePath, ".tmp"),
		}));
		const results = new Map<string, SubtitleExtractionResult>();
		const renamedTempPaths = new Set<string>();
		const maxBytesPerStream = this.dependencies.maxOutputBytesPerStream ?? MAX_OUTPUT_BYTES_PER_STREAM;
		const maxBytesPerFile = this.dependencies.maxOutputBytesPerFile ?? MAX_OUTPUT_BYTES_PER_FILE;

		try {
			// awaits: sequential — the output directory exists before ffmpeg writes into it
			await createDirectory(dirname(outputs[0]?.cacheFilePath ?? this.dependencies.subtitlesPath()));
			const { limitReason, runResult } = await this.runBoundedFfmpeg(mediaFilePath, outputs, signal, maxBytesPerStream, maxBytesPerFile);

			if (runResult && runResult.exitCode !== 0) {
				this.logger.error("FFmpeg failed to extract subtitle streams", new Error(runResult.stderr), {
					mediaFilePath,
					streamIndexes: tracks.map((track) => track.streamIndex),
					stderr: runResult.stderr,
				});
			}

			if (limitReason) {
				// The aborted run may have left truncated temp files beside complete-looking
				// ones; none of them is promoted, and the finally below deletes every temp.
				this.logger.warn("Subtitle extraction aborted at the output size limit", {
					mediaFilePath,
					reason: limitReason,
					maxBytesPerStream,
					maxBytesPerFile,
					streamIndexes: tracks.map((track) => track.streamIndex),
				});
				for (const output of outputs) results.set(output.track.subtitleId, failedExtraction(output.track.subtitleId, limitReason));

				return results;
			}

			const promoted = await this.promoteFinishedOutputs(outputs, maxBytesPerStream, maxBytesPerFile, renamedTempPaths);
			for (const [subtitleId, result] of promoted) results.set(subtitleId, result);

			await this.writeExtractionManifest(mediaFilePath, outputs, results, batch.manifestContext());
		} catch (error) {
			logExtractionError(
				this.logger,
				error,
				"Batched subtitle extraction cancelled",
				"Error during batched subtitle extraction",
				mediaFilePath,
			);

			for (const output of outputs) results.set(output.track.subtitleId, failedExtraction(output.track.subtitleId));
		} finally {
			for (const output of outputs) {
				// A promoted temp was renamed into the cache; deleting its old path would be a no-op repeat.
				if (renamedTempPaths.has(output.tempFilePath)) continue;
				await deleteFile(output.tempFilePath);
			}
		}

		return results;
	}

	/**
	 * Measures a finished batch again before anything is renamed into the
	 * cache, so a rendition that crossed a cap between polls never lands there.
	 * Renditions are accepted in order against the per-file budget; one refused
	 * rendition does not discard the smaller ones behind it.
	 */
	private async writeExtractionManifest(
		mediaFilePath: string,
		outputs: readonly ExtractionOutput[],
		results: ReadonlyMap<string, SubtitleExtractionResult>,
		manifestContext: SubtitleManifestContext,
	): Promise<void> {
		if (!(this.dependencies.vttPath || this.dependencies.resolveStorageMode)) return;

		const renditions: SubtitleManifestRendition[] = [];
		for (const output of outputs) {
			if (results.get(output.track.subtitleId)?.status !== "extracted") continue;
			renditions.push({
				subtitleId: output.track.subtitleId,
				streamIndex: output.track.streamIndex,
				fileName: basename(output.cacheFilePath),
			});
		}
		if (renditions.length > 0) await writeSubtitleCacheManifest(mediaFilePath, renditions, manifestContext);
	}

	/**
	 * Promotes finished temp outputs into the cache. An empty output, or one
	 * whose head is not WebVTT text, is refused without a size reason: promoted
	 * into the cache it would be served as a successful extraction forever, so
	 * the next request must extract again instead.
	 */
	private async promoteFinishedOutputs(
		outputs: readonly ExtractionOutput[],
		maxBytesPerStream: number,
		maxBytesPerFile: number,
		renamedTempPaths: Set<string>,
	): Promise<Map<string, SubtitleExtractionResult>> {
		const results = new Map<string, SubtitleExtractionResult>();
		let acceptedBytes = 0;

		// Stat every output in parallel; a rejected stat is re-thrown at its own
		// position below so renames before it still land exactly as before.
		const settledStats = await Promise.allSettled(outputs.map(async (output) => await getFileStats(output.tempFilePath)));

		for (let index = 0; index < outputs.length; index++) {
			const output = outputs[index];
			const settled = settledStats[index];
			if (!(output && settled)) continue;
			if (settled.status === "rejected") throw settled.reason;

			const stats = settled.value;
			if (!stats) {
				results.set(output.track.subtitleId, failedExtraction(output.track.subtitleId));
				continue;
			}

			if (stats.size > maxBytesPerStream) {
				this.logger.warn("Extracted subtitle exceeds the per-stream size limit and is refused", {
					subtitleId: output.track.subtitleId,
					size: stats.size,
					maxBytesPerStream,
				});
				results.set(output.track.subtitleId, failedExtraction(output.track.subtitleId, "output_limit_exceeded"));
				continue;
			}

			if (acceptedBytes + stats.size > maxBytesPerFile) {
				this.logger.warn("Extracted subtitle exceeds the per-file size limit and is refused", {
					subtitleId: output.track.subtitleId,
					size: stats.size,
					maxBytesPerFile,
				});
				results.set(output.track.subtitleId, failedExtraction(output.track.subtitleId, "total_output_limit_exceeded"));
				continue;
			}

			const head = OUTPUT_SNIFF_DECODER.decode(await file(output.tempFilePath).slice(0, OUTPUT_SNIFF_BYTES).bytes());
			if (detectSubtitleText(head) !== "vtt") {
				this.logger.warn("Extracted subtitle output is not WebVTT and is refused", {
					subtitleId: output.track.subtitleId,
					size: stats.size,
				});
				results.set(output.track.subtitleId, failedExtraction(output.track.subtitleId));
				continue;
			}

			acceptedBytes += stats.size;
			await rename(output.tempFilePath, output.cacheFilePath);
			renamedTempPaths.add(output.tempFilePath);
			results.set(output.track.subtitleId, {
				subtitleId: output.track.subtitleId,
				status: "extracted",
				content: { contentType: "text/vtt", file: file(output.cacheFilePath) },
			});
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
