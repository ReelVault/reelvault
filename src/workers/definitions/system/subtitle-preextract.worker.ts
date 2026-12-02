import { serverConfig } from "@/config/server/server.config";
import { MINUTE } from "@/config/server/server.constants";
import { systemResourcesService } from "@/config/system-resources.service";
import { hasCachedSubtitleVtt, scanSubtitleVttArtifacts } from "@/modules/subtitles/subtitle-artifact.scanner";
import { subtitleExtractorService } from "@/modules/subtitles/subtitle-extractor.service";
import { preExtractTextSubtitles, type SubtitlePreExtractionDependencies } from "@/modules/subtitles/subtitle-preextraction.service";
import { librariesRepository } from "@/repositories/libraries.repository";
import { mediaRepository } from "@/repositories/media-files.repository";
import { subtitlesRepository } from "@/repositories/subtitles.repository";
import { defineMaintenanceWorker } from "@/workers/utils/maintenance-worker.utils";
import { workerService } from "@/workers/worker.service";

const defaultDependencies: SubtitlePreExtractionDependencies = {
	findCandidates: async (limit, offset) => await subtitlesRepository.findEmbeddedCandidates(limit, offset),
	findMediaFilePath: async (mediaFileId) => (await mediaRepository.findForSubtitleExtraction(mediaFileId))?.filePath ?? null,
	hasCachedVtt: async (subtitleId, mediaFilePath) => await hasCachedSubtitleVtt(serverConfig.paths.subtitles, subtitleId, mediaFilePath),
	extract: async (subtitleId, mediaFilePath, streamIndex, signal) =>
		await subtitleExtractorService.extractToVtt(subtitleId, mediaFilePath, streamIndex, signal),
	extractBatch: async (mediaFilePath, tracks, signal) => await subtitleExtractorService.extractBatchToVtt(mediaFilePath, tracks, signal),
	cachedVttBytes: async () => {
		const libraryPaths = await librariesRepository.findActiveLibraryPaths();
		const files = await scanSubtitleVttArtifacts(
			serverConfig.paths.subtitles,
			libraryPaths.map((libraryPath) => libraryPath.path),
		);

		return files.reduce((total, file) => total + file.size, 0);
	},
	getConcurrency: () => Math.min(2, systemResourcesService.getHeavySubprocessConcurrency()),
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
