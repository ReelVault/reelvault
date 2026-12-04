import * as adminAudit from "./schemas/admin-audit.schema";
import * as apiKeys from "./schemas/api-keys.schema";
import * as auth from "./schemas/auth.schema";
import * as collections from "./schemas/collections.schema";
import * as companies from "./schemas/companies.schema";
import * as downloadPins from "./schemas/download-pins.schema";
import * as downloads from "./schemas/downloads.schema";
import * as episodes from "./schemas/episodes.schema";
import * as genres from "./schemas/genres.schema";
import * as images from "./schemas/images.schema";
import * as interruptedPlaybackSessions from "./schemas/interrupted-playback-sessions.schema";
import * as keywords from "./schemas/keywords.schema";
import * as libraries from "./schemas/libraries.schema";
import * as libraryDeleteOperations from "./schemas/library-delete-operations.schema";
import * as libraryProviderSettings from "./schemas/library-provider-settings.schema";
import * as mediaArtifacts from "./schemas/media-artifacts.schema";
import * as mediaChapters from "./schemas/media-chapters.schema";
import * as mediaFileIngestState from "./schemas/media-file-ingest-state.schema";
import * as mediaFiles from "./schemas/media-files.schema";
import * as mediaMarkers from "./schemas/media-markers.schema";
import * as mediaStats from "./schemas/media-stats.schema";
import * as metadata from "./schemas/metadata.schema";
import * as metadataExternalIds from "./schemas/metadata-external-ids.schema";
import * as metadataProviderSettings from "./schemas/metadata-provider-settings.schema";
import * as metadataStats from "./schemas/metadata-stats.schema";
import * as movies from "./schemas/movies.schema";
import * as notifications from "./schemas/notifications.schema";
import * as people from "./schemas/people.schema";
import * as playbackEvents from "./schemas/playback-events.schema";
import * as playbackProgress from "./schemas/playback-progress.schema";
import * as playlistItems from "./schemas/playlist-items.schema";
import * as playlists from "./schemas/playlists.schema";
import * as pluginGrants from "./schemas/plugin-grants.schema";
import * as pluginRepositories from "./schemas/plugin-repositories.schema";
import * as pluginStorage from "./schemas/plugin-storage.schema";
import * as pluginUiOverrides from "./schemas/plugin-ui-overrides.schema";
import * as profilePolicies from "./schemas/profile-policies.schema";
import * as profilePreferenceOverrides from "./schemas/profile-preferences.schema";
import * as profileSessionLocks from "./schemas/profile-session-locks.schema";
import * as profileStreamPrefs from "./schemas/profile-stream-prefs.schema";
import * as profiles from "./schemas/profiles.schema";
import * as providers from "./schemas/providers.schema";
import * as pushDevices from "./schemas/push-devices.schema";
import * as registrationInvites from "./schemas/registration-invites.schema";
import * as resourceMetrics from "./schemas/resource-metrics.schema";
import * as scanBlockedPaths from "./schemas/scan-blocked-paths.schema";
import * as scanFindings from "./schemas/scan-findings.schema";
import * as scanState from "./schemas/scan-state.schema";
import * as seasons from "./schemas/seasons.schema";
import * as subtitleProviderSettings from "./schemas/subtitle-provider-settings.schema";
import * as subtitles from "./schemas/subtitles.schema";
import * as systemSettings from "./schemas/system-settings.schema";
import * as updateHistory from "./schemas/update-history.schema";
import * as userRatings from "./schemas/user-ratings.schema";
import * as watchedHistory from "./schemas/watched-history.schema";
import * as watchlist from "./schemas/watchlist.schema";
import * as worker from "./schemas/worker.schema";
import * as workerOperations from "./schemas/worker-operations.schema";
import * as workerSchedules from "./schemas/worker-schedules.schema";

export const schema = {
	...adminAudit,
	...apiKeys,
	...auth,
	...collections,
	...downloads,
	...downloadPins,
	...companies,
	...episodes,
	...genres,
	...images,
	...keywords,
	...libraries,
	...libraryDeleteOperations,
	...libraryProviderSettings,
	...pluginUiOverrides,
	...mediaArtifacts,
	...mediaFileIngestState,
	...mediaFiles,
	...mediaChapters,
	...mediaMarkers,
	...mediaStats,
	...metadata,
	...metadataExternalIds,
	...metadataProviderSettings,
	...metadataStats,
	...subtitleProviderSettings,
	...notifications,
	...movies,
	...people,
	...pluginStorage,
	...pluginRepositories,
	...pluginGrants,
	...playbackEvents,
	...playbackProgress,
	...playlistItems,
	...playlists,
	...resourceMetrics,
	...profiles,
	...profilePolicies,
	...profilePreferenceOverrides,
	...profileSessionLocks,
	...profileStreamPrefs,
	...providers,
	...pushDevices,
	...registrationInvites,
	...systemSettings,
	...updateHistory,
	...worker,
	...workerOperations,
	...workerSchedules,
	...scanBlockedPaths,
	...scanFindings,
	...scanState,
	...seasons,
	...subtitles,
	...userRatings,
	...watchedHistory,
	...interruptedPlaybackSessions,
	...watchlist,
};
