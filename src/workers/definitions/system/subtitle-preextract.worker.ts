import { serverConfig } from "@/config/server/server.config";
import { MINUTE } from "@/config/server/server.constants";
import { systemResourcesService } from "@/config/system-resources.service";
import { subtitleExtractorService } from "@/modules/subtitles/extract/subtitle-extractor.service";
import {
	type CandidateWalkCursor,
	preExtractTextSubtitles,
	type SubtitlePreExtractionDependencies,
	VTT_BUDGET_BYTES,
} from "@/modules/subtitles/extract/subtitle-preextraction.service";
import { hasSidecarCachedSubtitleVtt, scanSubtitleVttArtifacts } from "@/modules/subtitles/files/subtitle-artifact.scanner";
import { findSubtitleSidecarDirectories } from "@/modules/subtitles/files/subtitle-cache-cleanup.service";
import { createSubtitleVttLocationResolver } from "@/modules/subtitles/files/subtitle-storage.utils";
import { subtitlesRepository } from "@/repositories/subtitles/subtitles.repository";
import { resolveConfinedLibraryFilePath } from "@/services/libraries/libraries.utils";
import { defineMaintenanceWorker } from "@/workers/utils/maintenance-worker.utils";
import { workerService } from "@/workers/worker.service";

/**
 * Resume point of the candidate walk, process-local on purpose: a persisted
 * cursor could skip tracks inserted before it after a restart, while starting
 * over only re-reads the prefix the cache already answers.
 */
const candidateCursor: CandidateWalkCursor = { position: undefined };

const defaultDependencies: SubtitlePreExtractionDependencies = {
	findCandidates: async (limit, after) => await subtitlesRepository.findEmbeddedCandidates(limit, after),
	resolveMediaFilePath: (mediaFilePath) => resolveConfinedLibraryFilePath(mediaFilePath),
	scanCachedVtt: async () => {
		// Capped at the pass budget: reaching it skips the pass, so stat-ing
		// the remaining roots would only price a scan nobody reads.
		const files = await scanSubtitleVttArtifacts(
			serverConfig.paths.subtitles,
			await findSubtitleSidecarDirectories(),
			undefined,
			VTT_BUDGET_BYTES,
		);

		return {
			paths: new Set(files.map((file) => file.filePath)),
			bytes: files.reduce((total, file) => total + file.size, 0),
		};
	},
	vttLocationsFor: (mediaFilePath) => createSubtitleVttLocationResolver(serverConfig.paths.subtitles, mediaFilePath),
	hasSidecarCachedVtt: async (sidecarLocation) => await hasSidecarCachedSubtitleVtt(sidecarLocation),
	extract: async (subtitleId, mediaFilePath, streamIndex, signal) =>
		await subtitleExtractorService.extractToVtt(subtitleId, mediaFilePath, streamIndex, signal),
	extractBatch: async (mediaFilePath, tracks, signal) => await subtitleExtractorService.extractBatchToVtt(mediaFilePath, tracks, signal),
	getConcurrency: () => Math.min(2, systemResourcesService.getHeavySubprocessConcurrency()),
	cursor: candidateCursor,
};

/** Bounded warm-up for text embedded subtitles after a scan; bitmap tracks are excluded in the service. */
export const subtitlePreExtractWorker = defineMaintenanceWorker({
	id: "subtitle-preextract",
	category: "file_cleanup",
	timeoutMs: 30 * MINUTE,
	trigger: { id: "subtitle-preextract-interval", type: "interval", intervalMinutes: 720 },
	run: async ({ signal }) => await preExtractTextSubtitles(defaultDependencies, signal),
});

/** Best-effort post-scan trigger; repeated scans join the already-queued pass. */
export async function enqueueSubtitlePreExtraction(): Promise<void> {
	await workerService.addItem(subtitlePreExtractWorker.id, {}, { dedupeKey: "subtitle-preextract" });
}
