import { defineRepository } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import {
	type MediaFileAuditRow,
	mediaFileAudioStreams,
	mediaFileSubtitles,
	mediaFiles,
	mediaFileVideoStreams,
} from "@/repositories/media/media-files.utils";
import { findMediaFileActionCounts, findMediaFileActionCountsByMetadataIds } from "./action-counts.reader";
import { findFirstPageByMetadataId } from "./first-page.reader";
import { findIngestProgress, markIngestDiscoveredEmitted, markIngestSidecarWritten } from "./ingest.writer";
import {
	findByFilePaths,
	findFirstFilePathByMetadataId,
	findPathsAndLibrariesByMetadataId,
	findSidecarFilesByMetadataId,
	type MediaFileAdoptionSource,
} from "./metadata-paths.reader";
import {
	findForPlaybackSession,
	findForStreamingDiagnostics,
	findForStreamingDuration,
	findForSubtitleExtraction,
	findForTechnicalRefresh,
	findForTechnicalRefreshLean,
	findPlaybackSessionData,
	getCatalogAuditRevision,
	scanAuditRows,
	type TechnicalRefreshLeanRow,
} from "./playback.reader";
import { findPlaybackContext } from "./playback-context.reader";
import { findEpisodeFileRowsForPlugins, findFileRowsPageForPlugins } from "./plugin-media.reader";
import {
	findByFilePath,
	findByIdForRead,
	findByLibraryAndPaths,
	findByPrimaryId,
	findCleanupData,
	findCleanupDataByMediaFileIds,
	findDownloadSourceById,
	findExistingIds,
	findIdByFilePath,
	findIdentitiesByIds,
	findIdentity,
	findIdentityWithLibrary,
	findIdsByMetadataIds,
	findMany,
	findOrphanedMediaFileIds,
	findPage,
	findPathsByIds,
	findRootsByMetadataId,
	findSizesByIds,
	findStatsByLibraryIdPage,
	hasMediaFileInDirectory,
	ping,
	scanAllIdentities,
	scanAllStoragePaths,
} from "./queries.reader";
import { findSidecarRebuildRows } from "./sidecar-rebuild.reader";
import { findStatsByLibraryIdPathPage } from "./stats.reader";
import {
	createWithStreams,
	deleteAndGetCleanup,
	deleteByIds,
	deleteByLibraryAndPaths,
	deleteByLibraryAndPathsAndGetCleanup,
	getCleanupByLibraryAndPaths,
	type LibraryPathCleanupItem,
	reassign,
	replaceEmbeddedSubtitles,
	replaceStreams,
	replaceTechnicalData,
	setDefault,
	updateAndRead,
	updatePaths,
} from "./writes.writer";

export type { PlaybackContext } from "./playback-context.reader";
export type { LibraryPathCleanupItem, MediaFileAdoptionSource, MediaFileAuditRow, TechnicalRefreshLeanRow };

/**
 * Facade over the media file store. The behavior lives in `media-files/`, grouped
 * into queries, playback reads, writes and ingest state; this object keeps the
 * singleton API and the stream/subtitle writes; the table-access delegations
 * come from `defineRepository`.
 */
const overrides = {
	insertVideoStreams: mediaFileVideoStreams.insert,
	insertAudioStreams: mediaFileAudioStreams.insert,
	insertSubtitles: mediaFileSubtitles.insert,
	deleteSubtitles: mediaFileSubtitles.delete,
	deleteVideoStreams: mediaFileVideoStreams.delete,
	deleteAudioStreams: mediaFileAudioStreams.delete,

	findPage,
	findFirstPageByMetadataId,
	findPathsByIds,
	findDownloadSourceById,
	findIdentityWithLibrary,
	findByIdForRead,
	updateAndRead,
	updatePaths,
	deleteAndGetCleanup,
	reassign,
	findIdByFilePath,
	ping,
	findExistingIds,
	findSizesByIds,
	hasMediaFileInDirectory,
	findForTechnicalRefresh,
	findForTechnicalRefreshLean,
	findForPlaybackSession,
	findPlaybackSessionData,
	findForStreamingDuration,
	findForStreamingDiagnostics,
	findForSubtitleExtraction,
	replaceTechnicalData,
	deleteByLibraryAndPathsAndGetCleanup,
	getCleanupByLibraryAndPaths,
	scanAuditRows,
	getCatalogAuditRevision,
	createWithStreams,
	markIngestSidecarWritten,
	markIngestDiscoveredEmitted,
	findIngestProgress,
	replaceStreams,
	replaceEmbeddedSubtitles,
	setDefault,
	findMany,
	findRootsByMetadataId,
	findPathsAndLibrariesByMetadataId,
	findSidecarFilesByMetadataId,
	findFirstFilePathByMetadataId,
	findMediaFileActionCounts,
	findMediaFileActionCountsByMetadataIds,
	scanAllIdentities,
	scanAllStoragePaths,
	findIdentity,
	findIdentitiesByIds,
	findByPrimaryId,
	// The generic table-access `findById` twin returns the flat row; keep the
	// hydrating read behind the same name (see AGENTS.md on repository twins).
	findById: findByPrimaryId,
	findByFilePath,
	findByFilePaths,
	findStatsByLibraryIdPage,
	findStatsByLibraryIdPathPage,
	findByLibraryAndPaths,
	deleteByLibraryAndPaths,
	findCleanupDataByMediaFileIds,
	findCleanupData,
	findOrphanedMediaFileIds,
	deleteByIds,
	findEpisodeFileRowsForPlugins,
	findFileRowsPageForPlugins,
	findIdsByMetadataIds,
	findPlaybackContext,
	findSidecarRebuildRows,
};

export const mediaRepository = defineRepository(mediaFiles, overrides);
