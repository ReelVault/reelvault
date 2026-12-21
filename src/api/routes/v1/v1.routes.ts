import Elysia from "elysia";

import { authRoutes } from "@/api/routes/v1/auth/auth.routes";
import { setupRoutes } from "@/api/routes/v1/auth/setup.routes";
import { twoFactorRoutes } from "@/api/routes/v1/auth/two-factor.routes";
import { catalogRoutes } from "@/api/routes/v1/catalog/catalog.routes";
import { collectionRoutes } from "@/api/routes/v1/catalog/collections.routes";
import { companiesRoutes } from "@/api/routes/v1/catalog/companies.routes";
import { episodeNeighborsRoutes } from "@/api/routes/v1/catalog/episode-neighbors.routes";
import { episodesRoutes } from "@/api/routes/v1/catalog/episodes.routes";
import { genreRoutes } from "@/api/routes/v1/catalog/genres.routes";
import { keywordsRoutes } from "@/api/routes/v1/catalog/keywords.routes";
import { lookupRoutes } from "@/api/routes/v1/catalog/lookup.routes";
import { metadataRoutes } from "@/api/routes/v1/catalog/metadata.routes";
import { peopleRoutes } from "@/api/routes/v1/catalog/people.routes";
import { providersRoutes } from "@/api/routes/v1/catalog/providers.routes";
import { searchRoutes } from "@/api/routes/v1/catalog/search.routes";
import { seasonsRoutes } from "@/api/routes/v1/catalog/seasons.routes";
import { downloadsRoutes } from "@/api/routes/v1/downloads/downloads.routes";
import { librariesRoutes } from "@/api/routes/v1/libraries/libraries.routes";
import { imagesRoutes } from "@/api/routes/v1/media/images.routes";
import { markersRoutes } from "@/api/routes/v1/media/markers.routes";
import { mediaFilesRoutes } from "@/api/routes/v1/media/media-files.routes";
import { subtitleProvidersRoutes, subtitlesRoutes } from "@/api/routes/v1/media/subtitles.routes";
import { notificationsRoutes, pushDevicesRoutes } from "@/api/routes/v1/notifications/notifications.routes";
import { castStreamRoutes } from "@/api/routes/v1/playback/cast-stream.routes";
import { eventsRoutes } from "@/api/routes/v1/playback/events.routes";
import { mePlaybackSessionsRoutes, playbackSessionsRoutes } from "@/api/routes/v1/playback/playback-sessions.routes";
import { playlistsRoutes } from "@/api/routes/v1/playlists/playlists.routes";
import { pluginsUiRoutes } from "@/api/routes/v1/plugins/plugins-ui.routes";
import { extRoutes, pluginsRoutes } from "@/api/routes/v1/plugins/plugins.routes";
import { announcementRoutes } from "@/api/routes/v1/system/announcement.routes";
import { healthRoutes } from "@/api/routes/v1/system/health.routes";
import { serverRoutes } from "@/api/routes/v1/system/server.routes";
import { calendarRoutes, discoverRoutes } from "@/api/routes/v1/users/discover.routes";
import { meAccountRoutes } from "@/api/routes/v1/users/me-account.routes";
import { mePreferenceResourceRoutes } from "@/api/routes/v1/users/me-preferences.resources.routes";
import { nextUpRoutes } from "@/api/routes/v1/users/me-preferences.routes";
import { meRatingsRoutes } from "@/api/routes/v1/users/me-ratings.routes";
import { meSeriesRoutes } from "@/api/routes/v1/users/me-series.routes";
import { meTitleHistoryRoutes } from "@/api/routes/v1/users/me-title-history.routes";
import { meWatchStateRoutes } from "@/api/routes/v1/users/me-watch-state.routes";
import { meRoutes } from "@/api/routes/v1/users/me.routes";
import { profilePoliciesRoutes } from "@/api/routes/v1/users/profile-policies.routes";
import { meSessionRoutes, profileReferenceRoutes, profilesRoutes } from "@/api/routes/v1/users/profiles.routes";

export const v1Routes = new Elysia()
	// Auth & User
	.use(setupRoutes)
	.use(authRoutes)
	.use(meAccountRoutes)
	.use(twoFactorRoutes)
	.use(profilesRoutes)
	.use(meSessionRoutes)
	.use(profileReferenceRoutes)
	.use(notificationsRoutes)
	.use(pushDevicesRoutes)
	.use(playlistsRoutes)
	.use(discoverRoutes)
	.use(calendarRoutes)
	.use(downloadsRoutes)
	.use(meRoutes)
	.use(meRatingsRoutes)
	.use(meWatchStateRoutes)
	.use(meSeriesRoutes)
	.use(nextUpRoutes)
	.use(mePreferenceResourceRoutes)
	.use(meTitleHistoryRoutes)

	// Media Files
	.use(librariesRoutes)
	.use(mediaFilesRoutes)
	.use(markersRoutes)
	.use(profilePoliciesRoutes)
	.use(playbackSessionsRoutes)
	.use(mePlaybackSessionsRoutes)
	.use(castStreamRoutes)
	.use(subtitlesRoutes)
	.use(subtitleProvidersRoutes)

	// Metadata
	.use(catalogRoutes)
	.use(searchRoutes)
	.use(metadataRoutes)
	.use(collectionRoutes)
	.use(companiesRoutes)
	.use(genreRoutes)
	.use(keywordsRoutes)
	.use(peopleRoutes)
	.use(imagesRoutes)
	.use(seasonsRoutes)
	.use(episodeNeighborsRoutes)
	.use(lookupRoutes)
	.use(episodesRoutes)

	// System
	.use(announcementRoutes)
	.use(healthRoutes)
	.use(serverRoutes)
	.use(eventsRoutes)

	// Plugins
	.use(providersRoutes)
	.use(pluginsUiRoutes)
	.use(pluginsRoutes)
	.use(extRoutes);
