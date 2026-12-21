import type { CreateMediaFile } from "@reelvault/sdk/common";

import type { ScanFindingReason } from "@/integrations/drizzle-orm/constants/scan-findings.constants";
import type { MediaFileVideoStreamWrite } from "@/repositories/media/media-files.utils";

import type { ChapterMarkerDraft } from "./probe/chapters-to-markers.utils";
import type { ChapterRowDraft } from "./probe/chapters-to-rows.utils";

export type LibraryType = "movie" | "tv_show" | "local_video";

/** A file the scan could not turn into a media file — recorded for the admin "needs attention" view. */
export interface SkippedMediaFile {
	skipReason: ScanFindingReason;
	fileName: string;
}

export type ProcessedMediaFile = Omit<CreateMediaFile, "libraryId" | "videoStreams"> & {
	videoStreams: MediaFileVideoStreamWrite[];
};

/** Identity of an additional episode covered by a multi-episode file (S01E01-E02). */
export interface AdditionalEpisodeTarget {
	metadataId: string;
	movieId: string | null;
	episodeId: string;
}

/** Processed file enriched with chapter-derived markers and the full chapter list — NOT part of CreateMediaFile. */
export interface ProcessedMediaFileWithMarkers extends ProcessedMediaFile {
	automaticMarkers?: ChapterMarkerDraft[];
	chapters?: ChapterRowDraft[];
	/** Remaining episodes of a range file — each gets its own media-file row sharing the same physical file. */
	additionalTargets?: AdditionalEpisodeTarget[];
}

export interface LibraryScanResult {
	filePaths: string[];
	newFilePaths: string[];
	/** Media-file ids whose file changed on disk (size/mtime) — re-probed during the scan. */
	changedMediaFileIds: string[];
	/** On-disk paths whose row still matches size and mtime — the incremental scan skips these. */
	unchangedFilePaths: string[];
	/** Files the scan actually removed from the library (empty when removals were skipped). */
	removedFilePaths: string[];
	/**
	 * Roots whose on-disk listing is incomplete (per-root timeout, walk or stat
	 * failure). Consumers must not treat their absence from `filePaths` as
	 * "gone" — e.g. scan-finding pruning skips these roots.
	 */
	incompleteRoots: string[];
}
