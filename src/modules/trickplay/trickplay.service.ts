import { join } from "node:path";

import { type BunFile, file } from "bun";

import type { TrickplayStorageMode } from "@/config/definitions/trickplay.definitions";
import { serverConfig } from "@/config/server/server.config";
import { MINUTE } from "@/config/server/server.constants";
import { systemResourcesService } from "@/config/system-resources.service";
import { CORE_ARTIFACTS_OWNER } from "@/integrations/drizzle-orm/constants/media-artifacts.constants";
import { parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { getEffectiveHwaccel } from "@/integrations/ffmpeg/capabilities/ffmpeg.capabilities";
import type { DetectedHwaccel } from "@/integrations/ffmpeg/capabilities/hwaccel.utils";
import { ffMpegService } from "@/integrations/ffmpeg/ffmpeg.service";
import {
	buildBatchedFrameExtractionCommand,
	buildPlaceholderFrameCommand,
	buildSpriteTileCommand,
	FRAME_BATCH_SIZE,
} from "@/integrations/ffmpeg/output/ffmpeg.frame-extract";
import { isStorageBudgetError, resolveCoreArtifactsBudgetBytes } from "@/modules/artifacts/artifacts-budget.utils";
import { selectDefaultOrFirstStream } from "@/modules/streaming/utils/stream-selection.utils";
import { listCoreTrickplayArtifacts, TRICKPLAY_ARTIFACT_KIND } from "@/modules/trickplay/trickplay-artifacts.utils";
import { StorageBudgetTracker } from "@/modules/trickplay/trickplay-budget.tracker";
import { resolveTrickplayHwDecodeArgs } from "@/modules/trickplay/trickplay-decode.utils";
import { resolveTrickplayLayout, type TrickplayLayout, writeFillerFrames } from "@/modules/trickplay/trickplay-layout.utils";
import { scaleTrickplayConcurrency } from "@/modules/trickplay/trickplay-limits.utils";
import {
	computeTrickplayPathKey,
	createTrickplayStorageKey,
	resolveArtifactPath,
	type TrickplayManifestArtifact,
} from "@/modules/trickplay/trickplay-storage.utils";
import { buildTrickplayCues, buildTrickplayVtt } from "@/modules/trickplay/trickplay-vtt.utils";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { writeCoreArtifact } from "@/services/artifacts/core-artifacts.writer";
import { mediaArtifactsService } from "@/services/artifacts/media-artifacts.service";
import { resolveConfinedLibraryFilePath } from "@/services/libraries/libraries.utils";
import { adoptTrickplayPreviews, writeTrickplayManifest } from "@/services/trickplay/trickplay-adoption.service";
import { resolveTrickplayStorageMode } from "@/services/trickplay/trickplay-storage.service";
import { resourceAllocator } from "@/system/resource-allocator.service";
import { serverRescueService } from "@/system/server-rescue.service";
import { type StorageFailureReason, storageHealthService } from "@/system/storage-health.service";
import { chunk } from "@/utils/array/array.utils";
import { delay, linkSignals, throwIfAborted } from "@/utils/async/cancellation.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { MIB } from "@/utils/bytes/bytes.utils";
import { DomainError, errorMessage } from "@/utils/errors/domain.errors";
import { createDirectory, deleteTemporaryDirectory } from "@/utils/filesystem/directory.utils";
import { deleteFile } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { clamp } from "@/utils/math/math.utils";

const CONTENT_TYPE_WEBP = "image/webp";
/**
 * The media file fields the preview generator reads: identity, location, duration
 * and the default video stream's class (the hardware-decode gate).
 */
const SOURCE_FIELDS = parseFields({
	fields:
		"id,filePath,duration,size,sourceMtimeMs,libraryId,videoStreams.index,videoStreams.isDefault,videoStreams.codecName,videoStreams.width,videoStreams.pixelFormat",
});
const CONTENT_TYPE_VTT = "text/vtt";

const TRICKPLAY_FRAME_ATTEMPTS = 2;
/** A black tile keeps the sprite usable when one frame cannot be read. */
const TRICKPLAY_PLACEHOLDER_TIMEOUT_MS = 30_000;
const TRICKPLAY_MEMORY_POLL_MS = 10_000;
const TRICKPLAY_MEMORY_WAIT_MS = 5 * MINUTE;

interface TrickplaySprite {
	url: string;
	tileCount: number;
}

interface TrickplayFrame {
	timeMs: number;
	framePath: string;
}

/** A frame still awaiting a successful read: where its result lands, and why its last attempt failed. */
interface RetryFrame extends TrickplayFrame {
	index: number;
	reason: StorageFailureReason;
}

/** One generation run: the source file, the scratch dir its sprites are staged in, and the frame timing. */
interface TrickplayJob {
	mediaFileId: string;
	filePath: string;
	pathKey: string;
	storageMode: TrickplayStorageMode;
	sourceSize: number | null;
	sourceMtimeMs: number | null;
	tempDir: string;
	layout: TrickplayLayout;
	frameCount: number;
	durationSeconds: number;
	effectiveInterval: number;
	peakChildRssBytes: number;
	/** Decode flags for this job's frame seeks: the gated hardware path, or none for software. */
	hwDecodeArgs: string[];
	placeholder?: Promise<Uint8Array> | undefined;
	/** The old previews this run replaces; the budget may count their bytes as reclaimed. */
	previousArtifactIds: string[];
	previousArtifactBytes: number;
	/** The blobs this run wrote, for the manifest that lets a fresh database adopt them. */
	writtenArtifacts: TrickplayManifestArtifact[];
}

export interface TrickplayGenerationResult {
	mediaFileId: string;
	frames: number;
	sprites: number;
	reused?: boolean;
	skipped?: "disabled" | "no-duration" | "storage-budget" | "storage-degraded" | "memory-pressure";
}

/** Progress is reported per frame and sprite so the worker can extend its stall deadline. */
export interface TrickplayGenerationHooks {
	onProgress?: (() => void) | undefined;
}

/**
 * Built-in trickplay generator: extracts preview frames, tiles them into sprite
 * sheets and registers sprite + WebVTT artifacts (`kind: "trickplay"`,
 * `pluginId: "core"`) in the shared media-artifacts store. The artifact shape is
 * exactly what the player's trickplay hook parses (WebVTT cues with
 * `<sprite url>#xywh=x,y,w,h` payloads), which makes the external plugin
 * `org.reelvault.trickplay` unnecessary. Core writes bypass the per-plugin
 * artifact quota and use the configurable core budget instead.
 */
/** ffmpeg stderr that means the storage failed the read, as opposed to the stream failing to decode. */
const STORAGE_IO_ERROR_PATTERN = /input\/output error|stale file handle|connection timed out|transport endpoint|no such device/i;

export class TrickplayService {
	readonly serviceName = "TrickplayService";
	readonly logger = createLogger("TrickplayService");

	private readonly budget: StorageBudgetTracker;
	/** The host accelerator, read per job; a seam so tests can pin the decode path of a class. */
	private readonly getHwaccel: () => DetectedHwaccel;

	constructor(budget?: StorageBudgetTracker, getHwaccel: () => DetectedHwaccel = getEffectiveHwaccel) {
		this.budget =
			budget ??
			new StorageBudgetTracker((skipped, details) =>
				this.logger.warn("Trickplay generation skipped: artifact storage budget exhausted", { skipped, ...details }),
			);
		this.getHwaccel = getHwaccel;
	}

	recordStorageBudgetSkip(details: Record<string, number> = {}): void {
		this.budget.record(details);
	}

	isStorageBudgetExhausted(): boolean {
		return this.budget.isExhausted();
	}

	async generateForMediaFile(
		mediaFileId: string,
		signal?: AbortSignal,
		hooks?: TrickplayGenerationHooks,
	): Promise<TrickplayGenerationResult> {
		throwIfAborted(signal);
		if (!serverConfig.trickplay.enabled) {
			return { mediaFileId, frames: 0, sprites: 0, skipped: "disabled" };
		}

		const source = await mediaRepository.findByPrimaryId({ primaryId: mediaFileId, fields: SOURCE_FIELDS });

		if (!source?.filePath)
			throw new DomainError("not_found", `Trickplay generation failed: media file '${mediaFileId}' not found`, {
				code: "media_file_not_found",
			});

		const filePath = await resolveConfinedLibraryFilePath(source.filePath);
		if (!filePath)
			throw new DomainError("not_found", `Media file '${mediaFileId}' is outside its library roots`, { code: "media_file.missing" });

		// A file whose storage just failed repeatedly is skipped until the health
		// cooldown passes — spawning another ffmpeg for it only repeats the hang.
		if (storageHealthService.isFileBlocked(filePath)) {
			this.logger.warn("Trickplay skipped: storage marked degraded", {
				mediaFileId,
				filePath,
				root: storageHealthService.getRootForPath(filePath),
			});

			return { mediaFileId, frames: 0, sprites: 0, skipped: "storage-degraded" };
		}

		const durationSeconds = source.duration ?? 0;
		if (durationSeconds <= 0) return { mediaFileId, frames: 0, sprites: 0, skipped: "no-duration" };

		const pathKey = computeTrickplayPathKey(filePath);
		// awaits: sequential — the storage mode is resolved before the previous generation is read
		const storageMode = await resolveTrickplayStorageMode(source.libraryId, filePath);
		const previousArtifacts = await listCoreTrickplayArtifacts(mediaFileId);
		// Only a database with no rows for this file adopts previews. An existing
		// generation is still regenerated on demand (admin regenerate, file change).
		if (previousArtifacts.length === 0) {
			const reused = await adoptTrickplayPreviews({
				mediaFileId,
				filePath,
				size: source.size ?? null,
				mtimeMs: source.sourceMtimeMs ?? null,
				pathKey,
			});
			if (reused) return { mediaFileId, ...reused, reused: true };
		}
		const previousArtifactIds = previousArtifacts.map((artifact) => artifact.id);
		const previousArtifactBytes = await mediaArtifactsService.getStoredBytesByIds(mediaFileId, previousArtifactIds);
		// Stop before touching the previous generation when even dropping this
		// file's own artifacts would not bring core storage back under budget.
		const budgetPath = resolveArtifactPath(createTrickplayStorageKey(storageMode, filePath, pathKey, "budget-check"));
		if (await this.exceedsArtifactBudget(previousArtifactBytes, budgetPath)) {
			return { mediaFileId, frames: 0, sprites: 0, skipped: "storage-budget" };
		}

		if (!(await this.waitForBackgroundHeadroom(signal, hooks))) {
			this.logger.warn("Trickplay deferred: server memory pressure did not clear", { mediaFileId });

			return { mediaFileId, frames: 0, sprites: 0, skipped: "memory-pressure" };
		}

		const layout = resolveTrickplayLayout();
		const intervalSeconds = Math.max(1, serverConfig.trickplay.intervalSeconds);
		const frameCount = clamp(Math.floor(durationSeconds / intervalSeconds), 1, serverConfig.trickplay.maxFramesPerFile);
		const effectiveInterval = durationSeconds / frameCount;
		// Sample the middle of each interval — avoids black frames at scene starts.
		const timestampsMs = Array.from({ length: frameCount }, (_, index) =>
			Math.round(((index + 0.5) * durationSeconds * 1000) / frameCount),
		);

		const tempDir = join(serverConfig.paths.transcodeTmp, `trickplay_${mediaFileId}_${crypto.randomUUID()}`);
		if (!(await createDirectory(tempDir))) {
			// create() logs the underlying fs error and returns false — fail with the
			// actual cause instead of later reporting an empty sprite.
			throw new DomainError("internal", "Trickplay temp directory could not be created", { code: "trickplay_temp_dir_failed" });
		}

		const sourceVideo = selectDefaultOrFirstStream(source.videoStreams);
		const hwDecodeArgs = resolveTrickplayHwDecodeArgs(sourceVideo, this.getHwaccel());

		const job: TrickplayJob = {
			mediaFileId,
			filePath,
			pathKey,
			storageMode,
			sourceSize: source.size ?? null,
			sourceMtimeMs: source.sourceMtimeMs ?? null,
			tempDir,
			layout,
			frameCount,
			durationSeconds,
			effectiveInterval,
			peakChildRssBytes: 0,
			hwDecodeArgs,
			previousArtifactIds,
			previousArtifactBytes,
			writtenArtifacts: [],
		};

		try {
			return await this.runGeneration(job, timestampsMs, signal, hooks);
		} finally {
			await deleteTemporaryDirectory(tempDir);
		}
	}

	/** The generation itself; the caller owns the temp directory's lifetime. */
	private async runGeneration(
		job: TrickplayJob,
		timestampsMs: readonly number[],
		signal: AbortSignal | undefined,
		hooks: TrickplayGenerationHooks | undefined,
	): Promise<TrickplayGenerationResult> {
		const { layout, mediaFileId } = job;
		const chunks = chunk(timestampsMs, layout.tilesPerSprite);

		this.logger.info("Trickplay generation started", {
			mediaFileId,
			filePath: job.filePath,
			durationSeconds: job.durationSeconds,
			frames: job.frameCount,
			sprites: chunks.length,
			columns: layout.columns,
		});
		throwIfAborted(signal);

		try {
			const sprites = await this.extractSprites(job, chunks, signal, hooks);
			throwIfAborted(signal);

			// The new generation is complete; drop the old one only after the new
			// cue track is stored — a missing new cue track must never be paired
			// with a deleted old one.
			const cueTrackId = crypto.randomUUID();
			const cueTrackStorageKey = createTrickplayStorageKey(job.storageMode, job.filePath, job.pathKey, cueTrackId);
			await writeCoreArtifact(
				{
					mediaFileId,
					kind: TRICKPLAY_ARTIFACT_KIND,
					contentType: CONTENT_TYPE_VTT,
					content: new TextEncoder().encode(buildTrickplayVtt(buildTrickplayCues(job, sprites), layout.tileWidth, layout.tileHeight)),
				},
				{ reclaimedBytes: job.previousArtifactBytes, storage: { artifactId: cueTrackId, storageKey: cueTrackStorageKey } },
			);
			job.writtenArtifacts.push({ id: cueTrackId, contentType: CONTENT_TYPE_VTT, storageKey: cueTrackStorageKey });
			// The manifest is written last: an incomplete generation must never be adopted.
			// awaits: sequential — the manifest must exist before the old generation is dropped
			await writeTrickplayManifest({
				filePath: job.filePath,
				pathKey: job.pathKey,
				size: job.sourceSize,
				mtimeMs: job.sourceMtimeMs,
				frames: job.frameCount,
				sprites: sprites.length,
				storageMode: job.storageMode,
				artifacts: job.writtenArtifacts,
			});

			await mediaArtifactsService.deleteByIds(mediaFileId, job.previousArtifactIds).catch((error: unknown) => {
				this.logger.warn("Failed to remove the previous trickplay generation", { mediaFileId, error: errorMessage(error) });
			});

			this.logger.info("Trickplay generated", {
				mediaFileId,
				frames: job.frameCount,
				sprites: sprites.length,
				peakChildRssMb: Math.round(job.peakChildRssBytes / MIB),
				parentRssMb: Math.round(process.memoryUsage().rss / MIB),
			});

			return { mediaFileId, frames: job.frameCount, sprites: sprites.length };
		} catch (error) {
			// Remove only the artifacts this attempt wrote. The previous
			// generation stays available for playback until a new one is complete.
			await this.removeNewArtifacts(mediaFileId, job.previousArtifactIds);
			const skipped = this.skipReasonFor(error);
			if (skipped === "storage-budget") {
				// Running out of budget is a storage condition, not a generation
				// failure — skip so the file is retried once space is freed.
				this.recordStorageBudgetSkip();
			}

			if (skipped) return { mediaFileId, frames: 0, sprites: 0, skipped };

			throw error;
		}
	}

	/** Maps the handled non-fatal generation errors to their skip reason. */
	private skipReasonFor(error: unknown): TrickplayGenerationResult["skipped"] | undefined {
		if (isStorageBudgetError(error)) return "storage-budget";
		if (error instanceof DomainError && error.code === "trickplay_storage_degraded") return "storage-degraded";
		if (error instanceof DomainError && error.code === "trickplay_memory_pressure") return "memory-pressure";

		return undefined;
	}

	/** Deletes the core artifacts this attempt wrote, leaving the previous generation and plugins untouched. */
	private async removeNewArtifacts(mediaFileId: string, previousIds: readonly string[]): Promise<void> {
		try {
			const previous = new Set(previousIds);
			const current = await listCoreTrickplayArtifacts(mediaFileId);
			const newIds = current.filter((artifact) => !previous.has(artifact.id)).map((artifact) => artifact.id);

			if (newIds.length > 0) await mediaArtifactsService.deleteByIds(mediaFileId, newIds);
		} catch (error) {
			this.logger.warn("Failed to remove partial trickplay artifacts", { mediaFileId, error: errorMessage(error) });
		}
	}

	/**
	 * Waits for memory pressure to clear, bounded so one job cannot hold the queue
	 * forever. The arc-aware reading makes the percentage meaningful on ZFS.
	 */
	private async waitForBackgroundHeadroom(signal: AbortSignal | undefined, hooks: TrickplayGenerationHooks | undefined): Promise<boolean> {
		const deadline = Date.now() + TRICKPLAY_MEMORY_WAIT_MS;

		while (Date.now() < deadline) {
			throwIfAborted(signal);

			const memoryPercent = resourceAllocator.getCurrentSnapshot()?.memory.percent ?? 0;
			const pressure = memoryPercent >= serverConfig.trickplay.pauseMemoryPercent;
			const throttling = serverRescueService.isThrottling();
			if (!(pressure || throttling)) return true;

			hooks?.onProgress?.();
			await delay(TRICKPLAY_MEMORY_POLL_MS, signal);
		}

		return false;
	}

	/** Whether dropping this file's own artifacts would still leave core storage over budget. */
	private async exceedsArtifactBudget(existingBytes: number, storagePath: string): Promise<boolean> {
		const [budgetBytes, storedBytes] = await Promise.all([
			resolveCoreArtifactsBudgetBytes(storagePath),
			mediaArtifactsService.getStoredBytes(CORE_ARTIFACTS_OWNER),
		]);
		if (storedBytes - existingBytes < budgetBytes) return false;

		this.recordStorageBudgetSkip({ storedBytes, existingBytes, budgetBytes });

		return true;
	}

	/**
	 * Renders each timestamp chunk into one WebP sprite sheet and stores it as a
	 * core trickplay artifact.
	 *
	 * Each grid is built from short batches of seeks instead of opening one
	 * decoder per tile inside a single ffmpeg process. A grid used to hold 25
	 * decoders at once, which multiplied the memory peak by the tile count and
	 * turned one seek per tile into 25 concurrent random reads on the library disk.
	 */
	private async extractSprites(
		job: TrickplayJob,
		chunks: number[][],
		signal: AbortSignal | undefined,
		hooks: TrickplayGenerationHooks | undefined,
	): Promise<TrickplaySprite[]> {
		// A failed grid (or a cancelled worker) aborts the siblings, so a
		// generation error does not leave ffmpeg processes decoding frames
		// nobody will read.
		const controller = new AbortController();
		const runSignal = linkSignals(controller.signal, signal);
		const inFlightWrites = new Set<Promise<unknown>>();
		let rendered: Array<{ sprite: TrickplaySprite; artifact: TrickplayManifestArtifact }>;
		try {
			rendered = await mapConcurrent(
				chunks,
				scaleTrickplayConcurrency(systemResourcesService.getTrickplayConcurrency(), serverConfig.trickplay.gridConcurrencyMultiplier),
				async (chunkTimeMs, spriteIndex) => {
					if (!(await this.waitForBackgroundHeadroom(runSignal, hooks))) {
						throw new DomainError("timeout", "Trickplay paused while the server is under memory pressure", {
							code: "trickplay_memory_pressure",
						});
					}

					const sprite = await this.renderSprite(job, spriteIndex, chunkTimeMs, runSignal, hooks);
					if (runSignal.aborted) throw runSignal.reason ?? new Error("Operation aborted");

					// Stored as rendered: writeFileWithRollback streams the BunFile to storage and deletes the temp source.
					const artifactId = crypto.randomUUID();
					const storageKey = createTrickplayStorageKey(job.storageMode, job.filePath, job.pathKey, artifactId);
					const writeTask = writeCoreArtifact(
						{ mediaFileId: job.mediaFileId, kind: TRICKPLAY_ARTIFACT_KIND, contentType: CONTENT_TYPE_WEBP, content: sprite.file },
						{ reclaimedBytes: job.previousArtifactBytes, storage: { artifactId, storageKey } },
					);
					inFlightWrites.add(writeTask);
					const written = await writeTask.finally(() => inFlightWrites.delete(writeTask));
					hooks?.onProgress?.();

					return {
						sprite: { url: written.url, tileCount: sprite.tileCount },
						artifact: { id: artifactId, contentType: CONTENT_TYPE_WEBP, storageKey },
					};
				},
				runSignal,
			);
		} catch (error) {
			controller.abort();
			// In-flight writes settle before cleanup reads the artifact rows.
			await Promise.allSettled(inFlightWrites);

			throw error;
		}

		job.writtenArtifacts.push(...rendered.map((entry) => entry.artifact));

		return rendered.map((entry) => entry.sprite);
	}

	/** Builds one grid from bounded single-frame reads into a single WebP sheet. */
	private async renderSprite(
		job: TrickplayJob,
		spriteIndex: number,
		chunkTimeMs: number[],
		signal: AbortSignal,
		hooks: TrickplayGenerationHooks | undefined,
	): Promise<{ file: BunFile; tileCount: number }> {
		const { layout } = job;
		const framesDir = join(job.tempDir, `frames_${spriteIndex}`);
		const spritePath = join(job.tempDir, `sprite_${spriteIndex}.webp`);

		if (!(await createDirectory(framesDir))) {
			throw new DomainError("internal", "Trickplay frame directory could not be created", {
				code: "trickplay_temp_dir_failed",
			});
		}

		try {
			const frames = chunkTimeMs.map((timeMs, frameIndex) => ({
				timeMs,
				framePath: join(framesDir, `frame_${String(frameIndex).padStart(4, "0")}.webp`),
			}));
			const batches = chunk(frames, FRAME_BATCH_SIZE);
			let successfulFrames = 0;
			await mapConcurrent(
				batches,
				scaleTrickplayConcurrency(systemResourcesService.getTrickplayFrameConcurrency(), serverConfig.trickplay.frameConcurrencyMultiplier),
				async (batch) => {
					throwIfAborted(signal);
					if (storageHealthService.isFileBlocked(job.filePath)) {
						throw new DomainError("internal", "Storage marked degraded while reading trickplay frames", {
							code: "trickplay_storage_degraded",
						});
					}

					const extracted = await this.extractFrameBatch(job, batch, signal);
					for (const [index, frame] of batch.entries()) {
						const ok = extracted[index] === true;
						if (ok) successfulFrames++;
						else await this.writePlaceholderFrame(job, frame.framePath, signal);
						hooks?.onProgress?.();
					}
				},
				signal,
			);

			if (successfulFrames === 0) {
				storageHealthService.recordFailure(job.filePath, "frame_error");
				throw new DomainError("internal", "Trickplay extraction produced no usable frames", { code: "trickplay_no_frames" });
			}

			await writeFillerFrames(frames, layout.tilesPerSprite);
			const rows = Math.ceil(layout.tilesPerSprite / layout.columns);
			const command = buildSpriteTileCommand(join(framesDir, "frame_%04d.webp"), layout.columns, rows, "webp", spritePath);
			const result = await this.runFfmpeg(
				job,
				command,
				systemResourcesService.scaledTimeoutMs(serverConfig.trickplay.tileTimeoutMs),
				signal,
			);

			if (result.exitCode !== 0) {
				const exitText = result.exitCode === null ? "signal" : String(result.exitCode);
				storageHealthService.recordFailure(job.filePath, "grid_error");
				throw new DomainError("internal", `Trickplay sprite assembly failed (exit ${exitText}): ${result.stderr.slice(-1_500)}`, {
					code: "trickplay_extraction_failed",
				});
			}

			const spriteFile = file(spritePath);
			if (spriteFile.size === 0) {
				storageHealthService.recordFailure(job.filePath, "empty_sprite");
				throw new DomainError("internal", `Trickplay sprite is empty: ${result.stderr.slice(-1_500)}`, {
					code: "trickplay_empty_sprite",
				});
			}

			storageHealthService.recordSuccess(job.filePath);

			return { file: spriteFile, tileCount: chunkTimeMs.length };
		} finally {
			await deleteTemporaryDirectory(framesDir);
		}
	}

	/** The batched command for one set of frame seeks: one process, one output per seek. */
	private buildFrameBatchCommand(job: TrickplayJob, batch: readonly TrickplayFrame[], hwDecodeArgs: string[]): string[] {
		return buildBatchedFrameExtractionCommand({
			inputPath: job.filePath,
			frames: batch.map(({ timeMs, framePath }) => ({ timeMs, outputPath: framePath })),
			width: job.layout.tileWidth,
			height: job.layout.tileHeight,
			format: "webp",
			hwDecodeArgs,
		});
	}

	/** Reads a batch of consecutive timestamps in one process, retrying only the failed outputs. */
	private async extractFrameBatch(job: TrickplayJob, batch: readonly TrickplayFrame[], signal: AbortSignal): Promise<boolean[]> {
		const extracted: boolean[] = batch.map(() => false);
		try {
			const command = this.buildFrameBatchCommand(job, batch, job.hwDecodeArgs);
			const timeoutMs = systemResourcesService.scaledTimeoutMs(serverConfig.trickplay.frameTimeoutMs * batch.length);
			await this.runFfmpeg(job, command, timeoutMs, signal);
			// One failing output makes ffmpeg exit non-zero while its siblings are
			// still written, so each output is judged by the frame it produced.
			for (const [index, frame] of batch.entries()) extracted[index] = file(frame.framePath).size > 0;
		} catch (error) {
			if (signal.aborted) throw error;

			this.logger.warn("Trickplay batch extraction threw", { mediaFileId: job.mediaFileId, error: errorMessage(error) });
		}

		await this.retryFailedFrames(job, batch, extracted, signal);

		return extracted;
	}

	/**
	 * Retries the batch's failed frames with the same batched command they were
	 * first read with, so a damaged batch pays one extra process start instead
	 * of one per frame. Per-frame outputs, the attempt bound and the failure
	 * classification are the ones the single-frame retries applied: each
	 * still-failed frame keeps its last attempt's reason, and its partial
	 * output is deleted before the caller writes the placeholder.
	 */
	private async retryFailedFrames(job: TrickplayJob, batch: readonly TrickplayFrame[], extracted: boolean[], signal: AbortSignal) {
		let pending = batch.flatMap<RetryFrame>((frame, index) =>
			extracted[index] === true ? [] : [{ ...frame, index, reason: "frame_error" }],
		);

		// A failed hardware attempt retries in software: the accelerator may refuse
		// a source or profile the CPU decoder still reads (the plugin sprite path's
		// pattern). Every later retry stays software.
		let retryDecodeArgs: string[] = job.hwDecodeArgs;
		if (retryDecodeArgs.length > 0 && pending.length > 0) {
			this.logger.warn("Hardware decode failed for trickplay frames — retrying with software decode", {
				mediaFileId: job.mediaFileId,
				frames: pending.length,
			});
			retryDecodeArgs = [];
		}

		for (let attempt = 2; attempt <= TRICKPLAY_FRAME_ATTEMPTS && pending.length > 0; attempt++) {
			for (const retryChunk of chunk(pending, FRAME_BATCH_SIZE))
				await this.retryFrameChunk(job, retryChunk, extracted, signal, retryDecodeArgs);
			pending = pending.filter(({ index }) => extracted[index] !== true);
		}

		// A frame that fails to decode is a damaged-stream symptom, not a sick mount, and one
		// bad file would otherwise reach the two-failure block after just two frames. Only
		// timeouts and read errors point at storage here; a job with no usable frame is recorded by the caller.
		for (const frame of pending) {
			if (frame.reason !== "frame_error") storageHealthService.recordFailure(job.filePath, frame.reason);
		}
	}

	/** One batched retry spawn over a chunk of still-failed frames; successes land in `extracted`, failures keep their reason. */
	private async retryFrameChunk(
		job: TrickplayJob,
		retryChunk: readonly RetryFrame[],
		extracted: boolean[],
		signal: AbortSignal,
		hwDecodeArgs: string[],
	) {
		throwIfAborted(signal);
		try {
			const timeoutMs = systemResourcesService.scaledTimeoutMs(serverConfig.trickplay.frameTimeoutMs * retryChunk.length);
			const result = await this.runFfmpeg(job, this.buildFrameBatchCommand(job, retryChunk, hwDecodeArgs), timeoutMs, signal);
			for (const frame of retryChunk) {
				// One failing output makes the whole process exit non-zero while its siblings
				// are still written, so multi-frame chunks judge each output by its file. A
				// lone retried frame keeps the single-frame rule: the exit code must be clean.
				const ok = file(frame.framePath).size > 0 && (retryChunk.length > 1 || result.exitCode === 0);
				if (ok) extracted[frame.index] = true;
				// ffmpeg reports a read error and a decode error alike as a non-zero exit; stderr tells them apart.
				else frame.reason = STORAGE_IO_ERROR_PATTERN.test(result.stderr) ? "io_error" : "frame_error";
			}
		} catch (error) {
			if (signal.aborted) throw error;

			const reason = error instanceof DomainError && error.code === "ffmpeg.timeout" ? "frame_timeout" : "frame_error";
			for (const frame of retryChunk) frame.reason = reason;
		}
		for (const frame of retryChunk) {
			if (extracted[frame.index] !== true) await deleteFile(frame.framePath);
		}
	}

	/** A black tile keeps the rest of the sprite usable when one frame is unreadable. */
	private async writePlaceholderFrame(job: TrickplayJob, framePath: string, signal: AbortSignal): Promise<void> {
		throwIfAborted(signal);
		// One render per job; concurrent failures share the same bytes.
		job.placeholder ??= this.renderPlaceholder(job, signal);
		await Bun.write(framePath, await job.placeholder);
	}

	private async renderPlaceholder(job: TrickplayJob, signal: AbortSignal): Promise<Uint8Array> {
		const placeholderPath = join(job.tempDir, "placeholder.webp");
		const command = buildPlaceholderFrameCommand(job.layout.tileWidth, job.layout.tileHeight, placeholderPath);
		const result = await this.runFfmpeg(job, command, TRICKPLAY_PLACEHOLDER_TIMEOUT_MS, signal);
		if (result.exitCode !== 0 || file(placeholderPath).size === 0) {
			throw new DomainError("internal", `Trickplay placeholder frame failed: ${result.stderr.slice(-500)}`, {
				code: "trickplay_placeholder_failed",
			});
		}

		return new Uint8Array(await file(placeholderPath).arrayBuffer());
	}

	/** Runs one ffmpeg command with its output discarded and records the child's peak memory. */
	private async runFfmpeg(job: TrickplayJob, command: string[], timeoutMs: number, signal: AbortSignal) {
		const result = await ffMpegService.runToCompletion(command, {
			timeoutMs,
			stdout: "ignore",
			maxOutputBytes: serverConfig.plugins.ffmpeg.maxOutputBytes,
			signal,
		});
		if (result.maxRssBytes !== undefined) {
			job.peakChildRssBytes = Math.max(job.peakChildRssBytes, result.maxRssBytes);
		}

		return result;
	}
}

export const trickplayService = new TrickplayService();
