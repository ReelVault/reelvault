import * as adminAudit from "@/integrations/drizzle-orm/schemas/admin/admin-audit.schema";
import * as resourceMetrics from "@/integrations/drizzle-orm/schemas/admin/resource-metrics.schema";
import * as systemSettings from "@/integrations/drizzle-orm/schemas/admin/system-settings.schema";
import * as mediaArtifacts from "@/integrations/drizzle-orm/schemas/artifacts/media-artifacts.schema";
import * as apiKeys from "@/integrations/drizzle-orm/schemas/auth/api-keys.schema";
import * as auth from "@/integrations/drizzle-orm/schemas/auth/auth.schema";
import * as registrationInvites from "@/integrations/drizzle-orm/schemas/auth/registration-invites.schema";
import * as collections from "@/integrations/drizzle-orm/schemas/catalog/collections.schema";
import * as companies from "@/integrations/drizzle-orm/schemas/catalog/companies.schema";
import * as episodes from "@/integrations/drizzle-orm/schemas/catalog/episodes.schema";
import * as genres from "@/integrations/drizzle-orm/schemas/catalog/genres.schema";
import * as keywords from "@/integrations/drizzle-orm/schemas/catalog/keywords.schema";
import * as metadataExternalIds from "@/integrations/drizzle-orm/schemas/catalog/metadata-external-ids.schema";
import * as metadataProviderSettings from "@/integrations/drizzle-orm/schemas/catalog/metadata-provider-settings.schema";
import * as metadataStats from "@/integrations/drizzle-orm/schemas/catalog/metadata-stats.schema";
import * as metadata from "@/integrations/drizzle-orm/schemas/catalog/metadata.schema";
import * as movies from "@/integrations/drizzle-orm/schemas/catalog/movies.schema";
import * as people from "@/integrations/drizzle-orm/schemas/catalog/people.schema";
import * as providers from "@/integrations/drizzle-orm/schemas/catalog/providers.schema";
import * as seasons from "@/integrations/drizzle-orm/schemas/catalog/seasons.schema";
import * as downloadPins from "@/integrations/drizzle-orm/schemas/downloads/download-pins.schema";
import * as downloads from "@/integrations/drizzle-orm/schemas/downloads/downloads.schema";
import * as images from "@/integrations/drizzle-orm/schemas/images/images.schema";
import * as libraries from "@/integrations/drizzle-orm/schemas/libraries/libraries.schema";
import * as libraryDeleteOperations from "@/integrations/drizzle-orm/schemas/libraries/library-delete-operations.schema";
import * as libraryProviderSettings from "@/integrations/drizzle-orm/schemas/libraries/library-provider-settings.schema";
import * as scanBlockedPaths from "@/integrations/drizzle-orm/schemas/libraries/scan-blocked-paths.schema";
import * as scanFindings from "@/integrations/drizzle-orm/schemas/libraries/scan-findings.schema";
import * as scanState from "@/integrations/drizzle-orm/schemas/libraries/scan-state.schema";
import * as mediaChapters from "@/integrations/drizzle-orm/schemas/media/media-chapters.schema";
import * as mediaFileIngestState from "@/integrations/drizzle-orm/schemas/media/media-file-ingest-state.schema";
import * as mediaFiles from "@/integrations/drizzle-orm/schemas/media/media-files.schema";
import * as mediaMarkers from "@/integrations/drizzle-orm/schemas/media/media-markers.schema";
import * as mediaStats from "@/integrations/drizzle-orm/schemas/media/media-stats.schema";
import * as notificationDeliveries from "@/integrations/drizzle-orm/schemas/notifications/notification-deliveries.schema";
import * as notifications from "@/integrations/drizzle-orm/schemas/notifications/notifications.schema";
import * as pushDevices from "@/integrations/drizzle-orm/schemas/notifications/push-devices.schema";
import * as interruptedPlaybackSessions from "@/integrations/drizzle-orm/schemas/playback/interrupted-playback-sessions.schema";
import * as playbackEvents from "@/integrations/drizzle-orm/schemas/playback/playback-events.schema";
import * as playbackProgress from "@/integrations/drizzle-orm/schemas/playback/playback-progress.schema";
import * as playlistItems from "@/integrations/drizzle-orm/schemas/playlists/playlist-items.schema";
import * as playlists from "@/integrations/drizzle-orm/schemas/playlists/playlists.schema";
import * as pluginGrants from "@/integrations/drizzle-orm/schemas/plugins/plugin-grants.schema";
import * as pluginRepositories from "@/integrations/drizzle-orm/schemas/plugins/plugin-repositories.schema";
import * as pluginStorage from "@/integrations/drizzle-orm/schemas/plugins/plugin-storage.schema";
import * as pluginUiOverrides from "@/integrations/drizzle-orm/schemas/plugins/plugin-ui-overrides.schema";
import * as subtitleProviderSettings from "@/integrations/drizzle-orm/schemas/subtitles/subtitle-provider-settings.schema";
import * as subtitles from "@/integrations/drizzle-orm/schemas/subtitles/subtitles.schema";
import * as updateHistory from "@/integrations/drizzle-orm/schemas/updates/update-history.schema";
import * as profilePolicies from "@/integrations/drizzle-orm/schemas/users/profile-policies.schema";
import * as profilePreferenceOverrides from "@/integrations/drizzle-orm/schemas/users/profile-preferences.schema";
import * as profileSessionLocks from "@/integrations/drizzle-orm/schemas/users/profile-session-locks.schema";
import * as profileStreamPrefs from "@/integrations/drizzle-orm/schemas/users/profile-stream-prefs.schema";
import * as profiles from "@/integrations/drizzle-orm/schemas/users/profiles.schema";
import * as userRatings from "@/integrations/drizzle-orm/schemas/users/user-ratings.schema";
import * as watchedHistory from "@/integrations/drizzle-orm/schemas/users/watched-history.schema";
import * as watchlist from "@/integrations/drizzle-orm/schemas/users/watchlist.schema";
import * as workerOperations from "@/integrations/drizzle-orm/schemas/workers/worker-operations.schema";
import * as workerSchedules from "@/integrations/drizzle-orm/schemas/workers/worker-schedules.schema";
import * as worker from "@/integrations/drizzle-orm/schemas/workers/worker.schema";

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
	...notificationDeliveries,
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
