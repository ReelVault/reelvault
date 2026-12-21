import { defineRelations, type ExtractTablesFromSchema, type RelationsBuilder } from "drizzle-orm";

import { schema } from "./database.schema";

type RelationsHelpers = RelationsBuilder<ExtractTablesFromSchema<typeof schema>>;

/**
 * Single source of truth for query relations.
 *
 * Tables stay focused on columns and constraints while this file describes
 * how the domain graph is traversed. This is the relation model expected by
 * Drizzle 1.0 and keeps relation definitions out of every table module.
 */
function relationsGroupOne(r: RelationsHelpers) {
	return {
		accounts: {
			user: r.one.users({ from: r.accounts.userId, to: r.users.id }),
		},
		collections: {
			providers: r.many.collectionProviders(),
			metadata: r.many.metadataCollections(),
		},
		collectionProviders: {
			collection: r.one.collections({ from: r.collectionProviders.collectionId, to: r.collections.id }),
			provider: r.one.providers({ from: r.collectionProviders.providerId, to: r.providers.id }),
		},
		companies: {
			image: r.one.images({ from: r.companies.imageId, to: r.images.id }),
			providers: r.many.companyProviders(),
			metadata: r.many.metadataCompanies(),
		},
		companyProviders: {
			company: r.one.companies({ from: r.companyProviders.companyId, to: r.companies.id }),
			provider: r.one.providers({ from: r.companyProviders.providerId, to: r.providers.id }),
		},
		episodes: {
			season: r.one.seasons({ from: r.episodes.seasonId, to: r.seasons.id }),
			image: r.one.images({ from: r.episodes.imageId, to: r.images.id }),
			ratings: r.many.episodeRatings(),
			providers: r.many.episodeProviders(),
			mediaFiles: r.many.mediaFiles(),
		},
		episodeRatings: {
			episode: r.one.episodes({ from: r.episodeRatings.episodeId, to: r.episodes.id }),
		},
		episodeProviders: {
			episode: r.one.episodes({ from: r.episodeProviders.episodeId, to: r.episodes.id }),
			provider: r.one.providers({ from: r.episodeProviders.providerId, to: r.providers.id }),
		},
		genres: {
			providers: r.many.genreProviders(),
			metadata: r.many.metadataGenres(),
		},
		genreProviders: {
			genre: r.one.genres({ from: r.genreProviders.genreId, to: r.genres.id }),
			provider: r.one.providers({ from: r.genreProviders.providerId, to: r.providers.id }),
		},
		images: {
			metadata: r.many.metadataImages(),
			companies: r.many.companies(),
			people: r.many.people(),
			episodes: r.many.episodes(),
			seasons: r.many.seasons(),
			libraries: r.many.libraries(),
		},
		keywords: {
			providers: r.many.keywordProviders(),
			metadata: r.many.metadataKeywords(),
		},
		keywordProviders: {
			keyword: r.one.keywords({ from: r.keywordProviders.keywordId, to: r.keywords.id }),
			provider: r.one.providers({ from: r.keywordProviders.providerId, to: r.providers.id }),
		},
		libraries: {
			image: r.one.images({ from: r.libraries.imageId, to: r.images.id }),
			paths: r.many.libraryPaths(),
			mediaFiles: r.many.mediaFiles(),
			mediaStats: r.one.libraryMediaStats(),
			deleteOperations: r.many.libraryDeleteOperations(),
			providerSettings: r.many.libraryProviderSettings(),
			scanBlockedPaths: r.many.scanBlockedPaths(),
			scanFindings: r.many.scanFindings(),
			scanState: r.one.scanState(),
		},
		libraryDeleteOperations: {
			library: r.one.libraries({ from: r.libraryDeleteOperations.libraryId, to: r.libraries.id }),
		},
		libraryMediaStats: {
			library: r.one.libraries({ from: r.libraryMediaStats.libraryId, to: r.libraries.id }),
		},
		libraryPaths: {
			library: r.one.libraries({ from: r.libraryPaths.libraryId, to: r.libraries.id }),
		},
		libraryProviderSettings: {
			library: r.one.libraries({ from: r.libraryProviderSettings.libraryId, to: r.libraries.id }),
		},
		scanBlockedPaths: {
			library: r.one.libraries({ from: r.scanBlockedPaths.libraryId, to: r.libraries.id }),
		},
		scanFindings: {
			library: r.one.libraries({ from: r.scanFindings.libraryId, to: r.libraries.id }),
			mediaFile: r.one.mediaFiles({ from: r.scanFindings.mediaFileId, to: r.mediaFiles.id }),
		},
		scanState: {
			library: r.one.libraries({ from: r.scanState.libraryId, to: r.libraries.id }),
		},
		mediaFiles: {
			artifacts: r.many.mediaArtifacts(),
			videoStreams: r.many.mediaFileVideoStreams(),
			audioStreams: r.many.mediaFileAudioStreams(),
			subtitles: r.many.subtitles(),
			ingestState: r.one.mediaFileIngestState(),
			interruptedSessions: r.many.interruptedPlaybackSessions(),
			scanFindings: r.many.scanFindings(),
			library: r.one.libraries({ from: r.mediaFiles.libraryId, to: r.libraries.id }),
			metadata: r.one.metadata({ from: r.mediaFiles.metadataId, to: r.metadata.id }),
			movie: r.one.movies({ from: r.mediaFiles.movieId, to: r.movies.id }),
			episode: r.one.episodes({ from: r.mediaFiles.episodeId, to: r.episodes.id }),
			watchedHistory: r.many.watchedHistory(),
			playbackEvents: r.many.playbackEvents(),
			playbackProgress: r.many.playbackProgress(),
			markers: r.many.mediaMarkers(),
			chapters: r.many.mediaChapters(),
			downloads: r.many.downloads(),
		},
		mediaFileIngestState: {
			mediaFile: r.one.mediaFiles({ from: r.mediaFileIngestState.mediaFileId, to: r.mediaFiles.id }),
		},
		interruptedPlaybackSessions: {
			profile: r.one.profiles({ from: r.interruptedPlaybackSessions.profileId, to: r.profiles.id }),
			mediaFile: r.one.mediaFiles({ from: r.interruptedPlaybackSessions.mediaFileId, to: r.mediaFiles.id }),
		},
	};
}

function relationsGroupTwo(r: RelationsHelpers) {
	return {
		mediaMarkers: {
			mediaFile: r.one.mediaFiles({ from: r.mediaMarkers.mediaFileId, to: r.mediaFiles.id }),
		},
		mediaChapters: {
			mediaFile: r.one.mediaFiles({ from: r.mediaChapters.mediaFileId, to: r.mediaFiles.id }),
		},
		mediaFileVideoStreams: {
			mediaFile: r.one.mediaFiles({ from: r.mediaFileVideoStreams.mediaFileId, to: r.mediaFiles.id }),
		},
		mediaArtifacts: {
			mediaFile: r.one.mediaFiles({ from: r.mediaArtifacts.mediaFileId, to: r.mediaFiles.id }),
		},
		mediaFileAudioStreams: {
			mediaFile: r.one.mediaFiles({ from: r.mediaFileAudioStreams.mediaFileId, to: r.mediaFiles.id }),
		},
		metadata: {
			collections: r.many.metadataCollections(),
			companies: r.many.metadataCompanies(),
			genres: r.many.metadataGenres(),
			keywords: r.many.metadataKeywords(),
			cast: r.many.metadataCast(),
			crew: r.many.metadataCrew(),
			images: r.many.metadataImages(),
			rating: r.many.metadataRatings(),
			providers: r.many.metadataProviders(),
			externalIds: r.many.metadataExternalIds(),
			userRatings: r.many.userRatings(),
			watchlist: r.many.watchlist(),
			playbackEvents: r.many.playbackEvents(),
			mediaFiles: r.many.mediaFiles(),
			movies: r.many.movies(),
			seasons: r.many.seasons(),
			streamPrefs: r.many.profileStreamPrefs(),
		},
		downloads: {
			profile: r.one.profiles({ from: r.downloads.profileId, to: r.profiles.id }),
			mediaFile: r.one.mediaFiles({ from: r.downloads.mediaFileId, to: r.mediaFiles.id }),
			pin: r.one.downloadPins({ from: r.downloads.id, to: r.downloadPins.downloadId }),
		},
		downloadPins: {
			download: r.one.downloads({ from: r.downloadPins.downloadId, to: r.downloads.id }),
		},
		metadataCollections: {
			metadata: r.one.metadata({ from: r.metadataCollections.metadataId, to: r.metadata.id }),
			collection: r.one.collections({ from: r.metadataCollections.collectionId, to: r.collections.id }),
		},
		metadataCompanies: {
			metadata: r.one.metadata({ from: r.metadataCompanies.metadataId, to: r.metadata.id }),
			company: r.one.companies({ from: r.metadataCompanies.companyId, to: r.companies.id }),
		},
		metadataGenres: {
			metadata: r.one.metadata({ from: r.metadataGenres.metadataId, to: r.metadata.id }),
			genre: r.one.genres({ from: r.metadataGenres.genreId, to: r.genres.id }),
		},
		metadataKeywords: {
			metadata: r.one.metadata({ from: r.metadataKeywords.metadataId, to: r.metadata.id }),
			keyword: r.one.keywords({ from: r.metadataKeywords.keywordId, to: r.keywords.id }),
		},
		metadataCast: {
			metadata: r.one.metadata({ from: r.metadataCast.metadataId, to: r.metadata.id }),
			person: r.one.people({ from: r.metadataCast.personId, to: r.people.id }),
		},
		metadataCrew: {
			metadata: r.one.metadata({ from: r.metadataCrew.metadataId, to: r.metadata.id }),
			person: r.one.people({ from: r.metadataCrew.personId, to: r.people.id }),
		},
		metadataExternalIds: {
			metadata: r.one.metadata({ from: r.metadataExternalIds.metadataId, to: r.metadata.id }),
		},
		metadataImages: {
			metadata: r.one.metadata({ from: r.metadataImages.metadataId, to: r.metadata.id }),
			image: r.one.images({ from: r.metadataImages.imageId, to: r.images.id }),
		},
		metadataRatings: {
			metadata: r.one.metadata({ from: r.metadataRatings.metadataId, to: r.metadata.id }),
		},
		metadataProviders: {
			metadata: r.one.metadata({ from: r.metadataProviders.metadataId, to: r.metadata.id }),
			provider: r.one.providers({ from: r.metadataProviders.providerId, to: r.providers.id }),
		},
		movies: {
			metadata: r.one.metadata({ from: r.movies.metadataId, to: r.metadata.id }),
			mediaFiles: r.many.mediaFiles(),
		},
		people: {
			image: r.one.images({ from: r.people.imageId, to: r.images.id }),
			cast: r.many.metadataCast(),
			crew: r.many.metadataCrew(),
		},
	};
}

function relationsGroupThree(r: RelationsHelpers) {
	return {
		playbackEvents: {
			profile: r.one.profiles({ from: r.playbackEvents.profileId, to: r.profiles.id }),
			mediaFile: r.one.mediaFiles({ from: r.playbackEvents.mediaFileId, to: r.mediaFiles.id }),
			metadata: r.one.metadata({ from: r.playbackEvents.metadataId, to: r.metadata.id }),
		},
		playbackProgress: {
			profile: r.one.profiles({ from: r.playbackProgress.profileId, to: r.profiles.id }),
			mediaFile: r.one.mediaFiles({ from: r.playbackProgress.mediaFileId, to: r.mediaFiles.id }),
		},
		profileStreamPrefs: {
			profile: r.one.profiles({ from: r.profileStreamPrefs.profileId, to: r.profiles.id }),
			metadata: r.one.metadata({ from: r.profileStreamPrefs.metadataId, to: r.metadata.id }),
		},
		profilePreferenceOverrides: {
			profile: r.one.profiles({ from: r.profilePreferenceOverrides.profileId, to: r.profiles.id }),
		},
		profilePolicies: {
			profiles: r.many.profiles(),
		},
		profiles: {
			user: r.one.users({ from: r.profiles.userId, to: r.users.id }),
			policy: r.one.profilePolicies({ from: r.profiles.policyId, to: r.profilePolicies.id }),
			notifications: r.many.notifications(),
			watchlist: r.many.watchlist(),
			userRatings: r.many.userRatings(),
			watchedHistory: r.many.watchedHistory(),
			playbackEvents: r.many.playbackEvents(),
			playbackProgress: r.many.playbackProgress(),
			interruptedSessions: r.many.interruptedPlaybackSessions(),
			preferences: r.many.profilePreferenceOverrides(),
			streamPrefs: r.many.profileStreamPrefs(),
			downloads: r.many.downloads(),
			sessionLocks: r.many.profileSessionLocks(),
		},
		providers: {
			collections: r.many.collectionProviders(),
			companies: r.many.companyProviders(),
			episodes: r.many.episodeProviders(),
			genres: r.many.genreProviders(),
			keywords: r.many.keywordProviders(),
			metadata: r.many.metadataProviders(),
			seasons: r.many.seasonProviders(),
		},
		seasons: {
			metadata: r.one.metadata({ from: r.seasons.metadataId, to: r.metadata.id }),
			image: r.one.images({ from: r.seasons.imageId, to: r.images.id }),
			rating: r.many.seasonRatings(),
			providers: r.many.seasonProviders(),
			episodes: r.many.episodes(),
		},
		seasonRatings: {
			season: r.one.seasons({ from: r.seasonRatings.seasonId, to: r.seasons.id }),
		},
		seasonProviders: {
			season: r.one.seasons({ from: r.seasonProviders.seasonId, to: r.seasons.id }),
			provider: r.one.providers({ from: r.seasonProviders.providerId, to: r.providers.id }),
		},
		sessions: {
			user: r.one.users({ from: r.sessions.userId, to: r.users.id }),
			profileLock: r.one.profileSessionLocks({ from: r.sessions.id, to: r.profileSessionLocks.sessionId }),
			pushDevices: r.many.pushDevices({ from: r.sessions.id, to: r.pushDevices.sessionId }),
		},
		profileSessionLocks: {
			session: r.one.sessions({ from: r.profileSessionLocks.sessionId, to: r.sessions.id }),
			profile: r.one.profiles({ from: r.profileSessionLocks.profileId, to: r.profiles.id }),
		},
		subtitles: {
			mediaFile: r.one.mediaFiles({ from: r.subtitles.mediaFileId, to: r.mediaFiles.id }),
		},
		userRatings: {
			profile: r.one.profiles({ from: r.userRatings.profileId, to: r.profiles.id }),
			metadata: r.one.metadata({ from: r.userRatings.metadataId, to: r.metadata.id }),
		},
		workerJobs: {
			operation: r.one.workerOperations({ from: r.workerJobs.operationId, to: r.workerOperations.id }),
			dependsOn: r.one.workerJobs({ from: r.workerJobs.dependsOnJobId, to: r.workerJobs.id }),
			dependents: r.many.workerJobs({ from: r.workerJobs.id, to: r.workerJobs.dependsOnJobId }),
		},
		workerOperations: {
			jobs: r.many.workerJobs(),
		},
		users: {
			profiles: r.many.profiles(),
			sessions: r.many.sessions(),
			accounts: r.many.accounts(),
			twoFactors: r.many.twoFactors(),
			apiKeys: r.many.apiKeys(),
			adminAuditLogs: r.many.adminAuditLogs(),
			updateHistory: r.many.updateHistory(),
			notifications: r.many.notifications(),
		},
		twoFactors: {
			user: r.one.users({ from: r.twoFactors.userId, to: r.users.id }),
		},
		apiKeys: {
			creator: r.one.users({ from: r.apiKeys.createdBy, to: r.users.id }),
		},
		adminAuditLogs: {
			actorUser: r.one.users({ from: r.adminAuditLogs.actorUserId, to: r.users.id }),
		},
		updateHistory: {
			actorUser: r.one.users({ from: r.updateHistory.actorUserId, to: r.users.id }),
		},
		notifications: {
			user: r.one.users({ from: r.notifications.userId, to: r.users.id }),
			profile: r.one.profiles({ from: r.notifications.profileId, to: r.profiles.id }),
			deliveries: r.many.notificationDeliveries(),
		},
		notificationDeliveries: {
			notification: r.one.notifications({ from: r.notificationDeliveries.notificationId, to: r.notifications.id }),
		},
		watchedHistory: {
			mediaFile: r.one.mediaFiles({ from: r.watchedHistory.mediaFileId, to: r.mediaFiles.id }),
			profile: r.one.profiles({ from: r.watchedHistory.profileId, to: r.profiles.id }),
		},
		watchlist: {
			profile: r.one.profiles({ from: r.watchlist.profileId, to: r.profiles.id }),
			metadata: r.one.metadata({ from: r.watchlist.metadataId, to: r.metadata.id }),
		},
	};
}

function relationsGroupFour(r: RelationsHelpers) {
	return {
		playlists: {
			profile: r.one.profiles({ from: r.playlists.profileId, to: r.profiles.id }),
			items: r.many.playlistItems(),
		},
		playlistItems: {
			playlist: r.one.playlists({ from: r.playlistItems.playlistId, to: r.playlists.id }),
		},
		pushDevices: {
			user: r.one.users({ from: r.pushDevices.userId, to: r.users.id }),
			session: r.one.sessions({ from: r.pushDevices.sessionId, to: r.sessions.id }),
			profile: r.one.profiles({ from: r.pushDevices.profileId, to: r.profiles.id }),
		},
	};
}

export const relations = defineRelations(schema, (r) => ({
	...relationsGroupOne(r),
	...relationsGroupTwo(r),
	...relationsGroupThree(r),
	...relationsGroupFour(r),
}));
