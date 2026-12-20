import { findContinueWatchingData } from "./continue-watching.reader";
import {
	deleteMetadataProgress,
	deleteProgress,
	deleteProgressForFiles,
	dismissContinueWatching,
	findEpisodeProgressData,
	findEpisodesProgressData,
	findExistingMediaFileIds,
	findMediaFileWithMetadata,
	findMetadataTypesByIds,
	findProgressUpdateData,
	findSeasonsMetadataIds,
	findSeasonsProgressData,
	findViewerProfilesByMetadataId,
	findWatchStateBulkData,
	restoreContinueWatching,
	upsertAdoptedProgress,
	upsertProgress,
	upsertProgressBulk,
} from "./progress.repository";
import {
	findMetadataDetailsData,
	findPlaybackProgressAndSmartPlayData,
	findProgressRows,
	findSmartPlayBatchData,
	findSmartPlayData,
	findWatchStatusBatchData,
} from "./smart-play.reader";

export const playbackRepository = {
	/** Distinct profiles that have watched any file of this metadata row. */
	findViewerProfilesByMetadataId,
	findProgressRows,
	/** One episode's season title probe and progress rows, for the episode state fragment. */
	findEpisodeProgressData,
	/** Many episodes' lean progress rows in one statement per chunk, for the episode list's state fragment. */
	findEpisodesProgressData,
	findMetadataTypesByIds,
	findSeasonsMetadataIds,
	/** Many seasons' lean progress rows in one statement per chunk, for the seasons' progress fragment. */
	findSeasonsProgressData,
	findPlaybackProgressAndSmartPlayData,
	findSmartPlayData,
	/** Details-view bundle: full files/seasons/episodes, progress and watched flag in one statement. */
	findMetadataDetailsData,
	/**
	 * Batched smart-play source data for a card grid (bounded id list, ≤50).
	 * Replaces the per-id `findSmartPlayData` fan-out; see {@link findSmartPlayBatchData}.
	 */
	findSmartPlayBatchData,
	/** Lean batch inputs for watch statuses: progress-computation columns only, one statement. */
	findWatchStatusBatchData,
	findProgressUpdateData,
	/** Bulk watch-state source data: files and the profile's progress in one statement per chunk. */
	findWatchStateBulkData,
	upsertProgress,
	upsertProgressBulk,
	upsertAdoptedProgress,
	deleteProgress,
	deleteProgressForFiles,
	/** The ids among `fileIds` that exist as media files. */
	findExistingMediaFileIds,
	findMediaFileWithMetadata,
	/** Hides a title from "Continue watching" without touching resume positions. */
	dismissContinueWatching,
	/** Clears the dismissal stamp so a hidden title returns to "Continue watching". */
	restoreContinueWatching,
	deleteMetadataProgress,
	findContinueWatchingData,
};
