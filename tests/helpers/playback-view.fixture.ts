import { schema } from "@/integrations/drizzle-orm/database.schema";

import { insertLibraries, insertMediaFiles, insertMetadata, type TestClient } from "./rows.fixture";

const SHAPE_TIMESTAMP = new Date("2025-01-02T03:04:05.000Z");

/** The frozen 1.6 playback-view wire shape of one movie with one file and no extra sections. */
export const PLAYBACK_VIEW_MOVIE_BODY = {
	mediaFile: {
		id: "shape-file",
		libraryId: "lib-shape",
		metadataId: "shape-movie",
		movieId: "shape-movie-row",
		episodeId: null,
		filePath: "/movies/shape.mkv",
		fileName: "shape.mkv",
		formatName: null,
		duration: null,
		size: null,
		sourceMtimeMs: null,
		bitRate: null,
		defaultVideoHeight: 0,
		source: null,
		edition: null,
		qualityTag: null,
		isDefault: false,
		isEnabled: true,
		createdAt: "2025-01-02T03:04:05.000Z",
		updatedAt: "2025-01-02T03:04:05.000Z",
		videoStreams: [],
		audioStreams: [],
		subtitles: [],
		library: {
			id: "lib-shape",
			name: "Shape",
			type: "movies",
			sortOrder: 0,
			imageId: null,
			icon: null,
			createdAt: "2025-01-02T03:04:05.000Z",
			updatedAt: "2025-01-02T03:04:05.000Z",
		},
	},
	metadata: {
		id: "shape-movie",
		stableKey: "movie:shape",
		primaryProviderId: null,
		title: "Shape",
		sortTitle: null,
		titleKey: "shape",
		sortTitleKey: "shape",
		numberingMode: null,
		originalTitle: null,
		overview: null,
		tagline: null,
		contentRating: null,
		type: "movie",
		status: null,
		releaseDate: "2020-01-01",
		originCountry: null,
		budget: null,
		revenue: null,
		popularity: 0,
		matchScore: null,
		hasMissingTranslation: false,
		hasPoster: false,
		ratingValue: null,
		latestMediaCreatedAt: null,
		runtimeSeconds: null,
		castOrder: 9999,
		createdAt: "2025-01-02T03:04:05.000Z",
		updatedAt: "2025-01-02T03:04:05.000Z",
	},
	effectivePreferences: {
		maxStreamingBitrateKbps: null,
		hdrMode: "auto",
	},
};

/** Seeds the movie whose playback-view answer is `PLAYBACK_VIEW_MOVIE_BODY`. */
export async function seedPlaybackViewMovie(client: TestClient): Promise<void> {
	await insertLibraries(client, { id: "lib-shape", name: "Shape", type: "movies", createdAt: SHAPE_TIMESTAMP, updatedAt: SHAPE_TIMESTAMP });
	await insertMetadata(client, {
		id: "shape-movie",
		stableKey: "movie:shape",
		title: "Shape",
		type: "movie",
		releaseDate: "2020-01-01",
		createdAt: SHAPE_TIMESTAMP,
		updatedAt: SHAPE_TIMESTAMP,
	});
	await client.insert(schema.movies).values({ id: "shape-movie-row", stableKey: "movie:shape", metadataId: "shape-movie" });
	await insertMediaFiles(client, {
		id: "shape-file",
		libraryId: "lib-shape",
		metadataId: "shape-movie",
		movieId: "shape-movie-row",
		fileName: "shape.mkv",
		filePath: "/movies/shape.mkv",
		createdAt: SHAPE_TIMESTAMP,
		updatedAt: SHAPE_TIMESTAMP,
	});
}
