import { serverConfig } from "@/config/server/server.config";
import type { SkippedMediaFile } from "@/modules/scanner/scanner.types";
import type { LibraryPathPolicies } from "@/repositories/libraries/reads.reader";
import { mediaMarkersRepository } from "@/repositories/media/media-markers.repository";
import { replaceChapters } from "@/services/media/media-files/chapters.service";
import { invalidateCatalogListsInBackground } from "@/utils/cache/response-body.cache";
import { assertFound, toDomainError } from "@/utils/errors/domain.errors";
import type { LocalLibraryWithRelations } from "@/utils/media/library.types";
import type { ApplicationContext } from "@/utils/safe-execute/task-context.types";
import { toApplicationContext } from "@/workers/utils/task-context.mapper";
import { toTaskSchedulingOptions } from "@/workers/utils/task-scheduling.mapper";
import { defineWorkerEnqueue } from "@/workers/utils/worker-enqueue.utils";
import { createWorkerDefinition } from "@/workers/worker.types";

import {
	completeFreshIngest,
	completeRetryIngest,
	enqueueTrickplayIfEnabled,
	importIngestSubtitles,
	ingestAdditionalTargets,
} from "./media-file-ingest/completion.utils";
import { defaultDependencies, flushSidecarArtworkBatch } from "./media-file-ingest/dependencies.utils";
import type {
	IngestCompletionInput,
	MediaFileIngestData,
	MediaFileIngestOrchestration,
	MediaFileIngestResult,
	MediaFileIngestTaskDependencies,
} from "./media-file-ingest/media-file-ingest.types";

// ─── Worker Definition ────────────────────────────────────────────────────────

export const mediaFileIngestWorker = createWorkerDefinition<MediaFileIngestData>(
	"media-file-ingest",
	() => serverConfig.workers.definitions.mediaFileIngest,
	async (context) =>
		await ingestMediaFileTask(context.data, toApplicationContext(context), defaultDependencies, {
			operationId: context.operationId,
			taskId: context.taskId,
			attempt: context.attempt,
		}),
);

// ─── Task Function ────────────────────────────────────────────────────────────

/** A file matched an existing media file only by skip-heuristics — record it as a scan finding. */
async function recordIngestSkip(
	data: MediaFileIngestData,
	mediaFile: SkippedMediaFile,
	context: ApplicationContext,
	dependencies: MediaFileIngestTaskDependencies,
): Promise<MediaFileIngestResult> {
	await dependencies.upsertScanFinding({
		libraryId: data.libraryId,
		filePath: data.filePath,
		fileName: mediaFile.fileName,
		reason: mediaFile.skipReason,
	});

	context.logger?.warn("Media file not imported — recorded in library scan findings", {
		libraryId: data.libraryId,
		filePath: data.filePath,
		reason: mediaFile.skipReason,
	});

	return {
		libraryId: data.libraryId,
		filePath: data.filePath,
		mediaFileId: null,
		created: false,
		skipReason: mediaFile.skipReason,
	};
}

interface LibraryPolicyArrays {
	entries: LibraryPathPolicies[];
	paths: string[];
}

/**
 * Policy arrays cached per library object identity. Production libraries come
 * from the identity-stable ingest cache, so every ingest task on one library
 * reuses the same arrays (and the processor's dedupe tokens) instead of
 * rebuilding them per file; a freshly loaded library is a new object and
 * rebuilds. The library object itself is never mutated by these reads.
 */
const policyArraysByLibrary = new WeakMap<LocalLibraryWithRelations, LibraryPolicyArrays>();

function libraryPolicyArrays(library: LocalLibraryWithRelations): LibraryPolicyArrays {
	let cached = policyArraysByLibrary.get(library);
	if (!cached) {
		cached = { entries: libraryPathPolicyEntries(library), paths: library.paths.map((path) => path.path) };
		policyArraysByLibrary.set(library, cached);
	}

	return cached;
}

/**
 * The policy fields of this task's already-loaded library, in the shape
 * recognition and the NFO locator resolve per file. Snapshot semantics: taken
 * from the library as loaded here, so a policy change after this load applies
 * from the next scan. Inactive paths are dropped, matching
 * findActiveLibraryPaths. This-library-only: with roots nested across
 * libraries, the longest-match pick sees this library alone — the divergence
 * the NFO threading already accepted.
 */
function libraryPathPolicyEntries(library: LocalLibraryWithRelations): LibraryPathPolicies[] {
	return library.paths
		.filter((path) => path.isActive)
		.map((path) => ({
			id: path.id,
			libraryId: path.libraryId,
			path: path.path,
			isActive: path.isActive,
			recognitionStrategy: path.recognitionStrategy ?? null,
			nfoLookupDepth: path.nfoLookupDepth ?? null,
			nfoCaseInsensitive: path.nfoCaseInsensitive ?? null,
			libraryRecognitionStrategy: library.recognitionStrategy ?? null,
			libraryNfoLookupDepth: library.nfoLookupDepth ?? null,
			libraryNfoCaseInsensitive: library.nfoCaseInsensitive ?? null,
		}));
}

export async function ingestMediaFileTask(
	data: MediaFileIngestData,
	context: ApplicationContext,
	dependencies: MediaFileIngestTaskDependencies = defaultDependencies,
	orchestration: MediaFileIngestOrchestration = {},
): Promise<MediaFileIngestResult> {
	try {
		context.signal?.throwIfAborted();
		const library = await dependencies.findLibrary(data.libraryId);
		assertFound(library, "Library", data.libraryId);

		const taskScheduling = toTaskSchedulingOptions(orchestration);
		const policyArrays = libraryPolicyArrays(library);
		const mediaFile = await dependencies.processFile(data.libraryType, data.filePath, true, {
			signal: context.signal,
			scheduling: taskScheduling,
			libraryId: data.libraryId,
			libraryPaths: policyArrays.paths,
			pathPolicyEntries: policyArrays.entries,
		});
		if (!mediaFile) {
			if (data.fromFinding) await dependencies.deleteScanFinding(data.libraryId, data.filePath);

			return { libraryId: data.libraryId, filePath: data.filePath, mediaFileId: null, created: false };
		}

		if ("skipReason" in mediaFile) {
			return await recordIngestSkip(data, mediaFile, context, dependencies);
		}

		// Chapter markers and the full chapter list are NOT part of CreateMediaFile — strip before insert.
		const { automaticMarkers, chapters, ...createData } = mediaFile;
		const { mediaFile: createdMediaFile, created } = await dependencies.createMediaFile({
			libraryId: data.libraryId,
			...createData,
		});
		if (data.fromFinding) await dependencies.deleteScanFinding(data.libraryId, data.filePath);

		if (created) {
			// A new title must not stay hidden behind a cached catalog list until its
			// TTL expires (metadata lists are cached for up to a minute).
			invalidateCatalogListsInBackground();
		}

		const input: IngestCompletionInput = {
			data,
			library,
			target: {
				mediaFileId: createdMediaFile.id,
				metadataId: mediaFile.metadataId,
				movieId: mediaFile.movieId ?? null,
				episodeId: mediaFile.episodeId ?? null,
			},
			context,
			orchestration,
			taskScheduling,
		};

		// A multi-episode file (S01E01-E02) owns one row per covered episode; the
		// main row above is the first episode, the rest are created here. Runs
		// regardless of the main row's created flag so a backfill re-ingest of an
		// older single-episode import still fills in the missing episodes.
		await ingestAdditionalTargets(mediaFile.additionalTargets ?? [], createData, input, dependencies);

		// Scoped replace touches only `source: "automatic"` rows; manual and
		// plugin markers survive rescans.
		if (automaticMarkers?.length) {
			await mediaMarkersRepository.replaceMarkersForMediaFile(
				createdMediaFile.id,
				automaticMarkers.map(({ type, startSeconds, endSeconds, label }) => ({
					type,
					startSeconds,
					endSeconds,
					...(label === null ? {} : { label }),
				})),
				{ source: "automatic", created },
			);
		}

		// The chapter list is a separate first-class entity, not an intro/credits marker.
		// A probed file always carries a list (possibly empty), so a retry also clears stale rows.
		if (chapters) await replaceChapters(createdMediaFile.id, chapters, { created });

		// awaits: sequential — subtitles are imported before trickplay is queued for the file
		await importIngestSubtitles(createdMediaFile.id, data.filePath, dependencies);
		// Built-in trickplay: generate previews for freshly ingested files.
		await enqueueTrickplayIfEnabled(createdMediaFile.id, library, data.filePath, dependencies);

		if (!created) {
			// A retry can land here when the first attempt created the row but
			// crashed before finishing its post-create side effects.
			if ((orchestration.attempt ?? 1) > 1) return await completeRetryIngest(input, dependencies);

			return { libraryId: data.libraryId, filePath: data.filePath, mediaFileId: createdMediaFile.id, created: false };
		}

		return await completeFreshIngest(input, dependencies);
	} catch (error) {
		// Shutdown cancels running tasks; never leave artwork queued behind a failed one.
		await flushSidecarArtworkBatch();
		throw toDomainError(error, `Media file ingest failed: ${data.filePath}`, "media.ingest_failed");
	}
}

// ─── Enqueue Function ─────────────────────────────────────────────────────────

const mediaFileIngestEnqueue = defineWorkerEnqueue<MediaFileIngestData>(mediaFileIngestWorker.id, (data) => ({
	dedupeKey: `${data.libraryId}:${data.filePath}`,
	reference: { type: "library", id: data.libraryId },
}));

export const enqueueMediaFileIngest = mediaFileIngestEnqueue.enqueue;

/** Batched variant of {@link enqueueMediaFileIngest} — one INSERT batch instead of one INSERT per file. */
export const enqueueManyMediaFileIngest = mediaFileIngestEnqueue.enqueueMany;
