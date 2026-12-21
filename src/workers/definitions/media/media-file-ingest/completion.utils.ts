import { serverConfig } from "@/config/server/server.config";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import type { MediaFileCreateData } from "@/repositories/media/media-files.utils";
import { resolveTrickplayAutoGenerationForLibrary } from "@/services/trickplay/trickplay-storage.service";
import { errorMessage } from "@/utils/errors/domain.errors";
import type { LocalLibraryWithRelations } from "@/utils/media/library.types";

import type {
	IngestCompletionInput,
	IngestTarget,
	MediaFileIngestResult,
	MediaFileIngestTaskDependencies,
} from "./media-file-ingest.types";

export async function importIngestSubtitles(
	mediaFileId: string,
	filePath: string,
	dependencies: MediaFileIngestTaskDependencies,
): Promise<void> {
	if (dependencies.importSidecarSubtitles) {
		await dependencies.importSidecarSubtitles(mediaFileId, filePath);
	}
}

export async function enqueueTrickplayIfEnabled(
	mediaFileId: string,
	library: LocalLibraryWithRelations,
	filePath: string,
	dependencies: MediaFileIngestTaskDependencies,
): Promise<void> {
	if (serverConfig.trickplay.enabled && resolveTrickplayAutoGenerationForLibrary(library, filePath)) {
		await dependencies.enqueueTrickplayGeneration(mediaFileId, library.id);
	}
}

function correlationIdFor(input: IngestCompletionInput, target: IngestTarget): string {
	return input.context.correlationId ?? input.orchestration.operationId ?? target.mediaFileId;
}

async function saveIngestSidecars(
	target: IngestTarget,
	input: IngestCompletionInput,
	dependencies: MediaFileIngestTaskDependencies,
): Promise<void> {
	await dependencies.saveSidecars(input.library, [
		{
			filePath: input.data.filePath,
			metadataId: target.metadataId,
			movieId: target.movieId,
			episodeId: target.episodeId,
		},
	]);
}

async function emitIngestDiscovered(
	target: IngestTarget,
	input: IngestCompletionInput,
	dependencies: MediaFileIngestTaskDependencies,
): Promise<void> {
	if (dependencies.hasSubscribers && !dependencies.hasSubscribers("media.file.discovered")) return;

	await dependencies.emitMediaDiscovered({
		libraryId: input.data.libraryId,
		mediaFileId: target.mediaFileId,
		correlationId: correlationIdFor(input, target),
	});
}

async function emitIngestIdentified(
	target: IngestTarget,
	input: IngestCompletionInput,
	dependencies: MediaFileIngestTaskDependencies,
): Promise<void> {
	if (dependencies.hasSubscribers && !dependencies.hasSubscribers("media.file.identified")) return;

	await dependencies.emitMediaIdentified({
		mediaFileId: target.mediaFileId,
		metadataId: target.metadataId,
		status: "matched",
		correlationId: correlationIdFor(input, target),
	});
}

/** Enqueues the follow-up analysis every completed ingest needs; returns its task id. */
async function enqueueCompletionAnalysis(
	target: IngestTarget,
	input: IngestCompletionInput,
	dependencies: MediaFileIngestTaskDependencies,
): Promise<string> {
	const analysisTask = await dependencies.enqueueAnalysis(
		{
			libraryId: input.data.libraryId,
			mediaFileId: target.mediaFileId,
			metadataId: target.metadataId,
		},
		input.taskScheduling,
	);

	return analysisTask.id;
}

function ingestCompletionResult(input: IngestCompletionInput, created: boolean, analysisTaskId: string): MediaFileIngestResult {
	return {
		libraryId: input.data.libraryId,
		filePath: input.data.filePath,
		mediaFileId: input.target.mediaFileId,
		created,
		analysisTaskId,
	};
}

/** Reruns only the post-create side effects a crashed prior attempt may have left unfinished. */
async function repairIngestSideEffects(
	target: IngestTarget,
	input: IngestCompletionInput,
	dependencies: MediaFileIngestTaskDependencies,
): Promise<void> {
	let progress: Awaited<ReturnType<NonNullable<typeof dependencies.readIngestProgress>>> | undefined;
	if (dependencies.readIngestProgress) {
		progress = await dependencies.readIngestProgress(target.mediaFileId);
	}
	// No progress row means the crashed attempt never reached the marking step —
	// the side effects still need to run.
	if (!progress?.sidecarWritten) {
		// awaits: sequential — the mark is set only after the sidecars are written
		await saveIngestSidecars(target, input, dependencies);
		await dependencies.markSidecarWritten?.(target.mediaFileId);
	}

	if (!progress?.discoveredEmitted) {
		// awaits: sequential — the mark is set only after the event is emitted
		await emitIngestDiscovered(target, input, dependencies);
		await dependencies.markDiscoveredEmitted?.(target.mediaFileId);
	}
}

/** Repairs a retried target, then enqueues its analysis. Deduped by media file, so re-running after a crash is safe. */
async function completeRetryTarget(
	target: IngestTarget,
	input: IngestCompletionInput,
	dependencies: MediaFileIngestTaskDependencies,
): Promise<string> {
	await repairIngestSideEffects(target, input, dependencies);

	return await enqueueCompletionAnalysis(target, input, dependencies);
}

/** The side effects a first-time ingest publishes: sidecar, discovered and identified events. */
async function publishFreshIngest(
	target: IngestTarget,
	input: IngestCompletionInput,
	dependencies: MediaFileIngestTaskDependencies,
): Promise<void> {
	// awaits: sequential — each event and mark follows the step that produced it
	await saveIngestSidecars(target, input, dependencies);
	await dependencies.markSidecarWritten?.(target.mediaFileId);
	await emitIngestDiscovered(target, input, dependencies);
	await dependencies.markDiscoveredEmitted?.(target.mediaFileId);
	await emitIngestIdentified(target, input, dependencies);
}

/** Retry completion: a crashed prior attempt may have left side effects unfinished. */
export async function completeRetryIngest(
	input: IngestCompletionInput,
	dependencies: MediaFileIngestTaskDependencies,
): Promise<MediaFileIngestResult> {
	const analysisTaskId = await completeRetryTarget(input.target, input, dependencies);

	return ingestCompletionResult(input, false, analysisTaskId);
}

/** First-attempt completion: persist sidecars, emit plugin events, enqueue analysis. */
export async function completeFreshIngest(
	input: IngestCompletionInput,
	dependencies: MediaFileIngestTaskDependencies,
): Promise<MediaFileIngestResult> {
	await publishFreshIngest(input.target, input, dependencies);
	// File counts/size in the library stats cache changed.
	librariesRepository.clearStatsCache();

	const analysisTaskId = await enqueueCompletionAnalysis(input.target, input, dependencies);

	return ingestCompletionResult(input, true, analysisTaskId);
}

/** Post-create side effects every additional target row needs on a first ingest. */
async function completeAdditionalTarget(
	target: IngestTarget,
	input: IngestCompletionInput,
	dependencies: MediaFileIngestTaskDependencies,
): Promise<void> {
	// awaits: sequential — each follow-up step is queued only after the step before it has finished
	await importIngestSubtitles(target.mediaFileId, input.data.filePath, dependencies);
	await enqueueTrickplayIfEnabled(target.mediaFileId, input.library, input.data.filePath, dependencies);
	await enqueueCompletionAnalysis(target, input, dependencies);
	await publishFreshIngest(target, input, dependencies);
}

/** Creates the extra rows of a multi-episode file; a new row is completed, an existing one is repaired on a retry. */
export async function ingestAdditionalTargets(
	targets: ReadonlyArray<Omit<IngestTarget, "mediaFileId">>,
	createData: Omit<MediaFileCreateData, "libraryId">,
	input: IngestCompletionInput,
	dependencies: MediaFileIngestTaskDependencies,
): Promise<void> {
	const { data, context, orchestration } = input;

	for (const target of targets) {
		try {
			const { mediaFile: episodeFile, created: episodeCreated } = await dependencies.createMediaFile({
				libraryId: data.libraryId,
				...createData,
				metadataId: target.metadataId,
				movieId: target.movieId,
				episodeId: target.episodeId,
			});

			const episodeTarget: IngestTarget = {
				mediaFileId: episodeFile.id,
				metadataId: target.metadataId,
				movieId: target.movieId,
				episodeId: target.episodeId,
			};

			if (episodeCreated) {
				await completeAdditionalTarget(episodeTarget, input, dependencies);
			} else if ((orchestration.attempt ?? 1) > 1) {
				// The row exists but a crashed prior attempt may not have finished
				// its side effects — the scan re-ingests range files until the span
				// is filled, so this repair must run instead of skipping forever.
				await completeRetryTarget(episodeTarget, input, dependencies);
			}
		} catch (error) {
			// The row count stays below the file's span, so the next scan
			// re-ingests this file and retries the missing episode.
			context.logger?.warn("Multi-episode target ingest failed", {
				filePath: data.filePath,
				episodeId: target.episodeId,
				error: errorMessage(error),
			});
		}
	}
}
