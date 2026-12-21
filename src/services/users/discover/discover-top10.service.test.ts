import { beforeEach, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { insertMetadata, insertProfiles, insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { discoverTop10Service } from "./discover-top10.service";

const NOW = Date.parse("2026-01-15T12:00:00.000Z");
const db = useTestDatabase();
const client = db.client;

async function seedMovie(metadataId: string): Promise<string> {
	return await insertMovieMediaFile(client(), `/top10/${metadataId}.mkv`, metadataId);
}

async function complete({
	session,
	metadataId,
	mediaFileId,
	createdAt,
	profileId = "profile-1",
	eventKind = "complete",
}: {
	session: string;
	metadataId: string;
	mediaFileId: string;
	createdAt: string;
	profileId?: string | undefined;
	eventKind?: string | undefined;
}): Promise<void> {
	await client()
		.insert(schema.playbackEvents)
		.values({
			id: `event-${session}`,
			profileId,
			mediaFileId,
			metadataId,
			sessionId: session,
			eventKind,
			createdAt: new Date(createdAt),
		});
}

beforeEach(async () => {
	await insertUsers(client(), [
		{ id: "user-1", name: "Ada", email: "ada@example.test", emailVerified: true },
		{ id: "user-2", name: "Bob", email: "bob@example.test", emailVerified: true },
	]);
	await insertProfiles(client(), [
		{ id: "profile-1", userId: "user-1", name: "Main" },
		{ id: "profile-2", userId: "user-2", name: "Other" },
	]);
});

test("an empty window returns an empty list with the window bounds", async () => {
	const result = await discoverTop10Service.getTop10({ window: "week" }, NOW);

	expect(result).toEqual({
		window: "week",
		since: "2026-01-08T12:00:00.000Z",
		generatedAt: "2026-01-15T12:00:00.000Z",
		items: [],
	});
});

test("non-complete events never contribute plays", async () => {
	const fileId = await seedMovie("movie-started");
	for (const [session, eventKind] of [
		["s-start", "start"],
		["s-pause", "pause"],
		["s-stop", "stop"],
		["s-resume", "resume"],
	] as const) {
		await complete({ session, metadataId: "movie-started", mediaFileId: fileId, createdAt: "2026-01-14T12:00:00.000Z", eventKind });
	}

	const result = await discoverTop10Service.getTop10({ window: "week" }, NOW);

	expect(result.items).toEqual([]);
});

test("the week cutoff excludes older completes that the month window includes", async () => {
	const recentFile = await seedMovie("movie-recent");
	const olderFile = await seedMovie("movie-older");
	await complete({ session: "s-recent", metadataId: "movie-recent", mediaFileId: recentFile, createdAt: "2026-01-10T12:00:00.000Z" });
	await complete({ session: "s-older", metadataId: "movie-older", mediaFileId: olderFile, createdAt: "2026-01-05T12:00:00.000Z" });

	const week = await discoverTop10Service.getTop10({ window: "week" }, NOW);
	const month = await discoverTop10Service.getTop10({ window: "month" }, NOW);

	expect(week.since).toBe("2026-01-08T12:00:00.000Z");
	expect(week.items.map((item) => item.metadata.id)).toEqual(["movie-recent"]);
	expect(month.since).toBe("2025-12-16T12:00:00.000Z");
	expect(month.items.map((item) => item.metadata.id)).toEqual(["movie-older", "movie-recent"]);
});

test("repeated completes count once each across profiles and rank first", async () => {
	const topFile = await seedMovie("movie-top");
	const otherFile = await seedMovie("movie-other");
	await complete({ session: "s-top-1", metadataId: "movie-top", mediaFileId: topFile, createdAt: "2026-01-13T12:00:00.000Z" });
	await complete({
		session: "s-top-2",
		metadataId: "movie-top",
		mediaFileId: topFile,
		createdAt: "2026-01-14T12:00:00.000Z",
		profileId: "profile-2",
	});
	await complete({ session: "s-other", metadataId: "movie-other", mediaFileId: otherFile, createdAt: "2026-01-14T12:00:00.000Z" });

	const result = await discoverTop10Service.getTop10({ window: "week" }, NOW);

	expect(result.items.map((item) => [item.rank, item.plays, item.metadata.id])).toEqual([
		[1, 2, "movie-top"],
		[2, 1, "movie-other"],
	]);
});

test("equal play counts break ties by metadata id", async () => {
	for (const id of ["movie-c", "movie-a", "movie-b"]) {
		const fileId = await seedMovie(id);
		await complete({ session: `s-${id}`, metadataId: id, mediaFileId: fileId, createdAt: "2026-01-14T12:00:00.000Z" });
	}

	const result = await discoverTop10Service.getTop10({ window: "week" }, NOW);

	expect(result.items.map((item) => [item.plays, item.metadata.id])).toEqual([
		[1, "movie-a"],
		[1, "movie-b"],
		[1, "movie-c"],
	]);
});

test("the metadata card carries its title, type, poster and rating relations", async () => {
	const fileId = await seedMovie("movie-card");
	await complete({ session: "s-card", metadataId: "movie-card", mediaFileId: fileId, createdAt: "2026-01-14T12:00:00.000Z" });
	await client().insert(schema.images).values({
		id: "image-poster",
		stableKey: "poster:movie-card",
		localPath: "/images/movie-card.jpg",
		contentType: "image/jpeg",
	});
	await client().insert(schema.metadataImages).values({
		metadataId: "movie-card",
		imageId: "image-poster",
		imageType: "poster",
	});
	await client().insert(schema.metadataRatings).values({
		metadataId: "movie-card",
		source: "tmdb",
		value: 8,
		votes: 120,
		maxValue: 10,
	});

	const result = await discoverTop10Service.getTop10({ window: "week" }, NOW);
	const metadata = result.items[0]?.metadata;

	expect(metadata).toMatchObject({
		id: "movie-card",
		title: "movie-card",
		type: "movie",
		releaseDate: "2020-01-01",
	});
	expect(metadata?.images[0]).toMatchObject({ imageType: "poster", data: { id: "image-poster" } });
	expect(metadata?.rating.scores).toEqual([
		{ metadataId: "movie-card", source: "tmdb", label: null, value: 8, votes: 120, maxValue: 10, url: null },
	]);
});

test("type narrows the ranking to one metadata type", async () => {
	const movieFile = await seedMovie("movie-typed");
	await client().insert(schema.libraries).values({ id: "lib-show", name: "Shows", type: "tv_shows" });
	await insertMetadata(client(), {
		id: "show-typed",
		stableKey: "show:typed",
		title: "Typed Show",
		type: "tv_show",
		releaseDate: "2020-01-01",
	});
	await client()
		.insert(schema.seasons)
		.values({ id: "season-typed", stableKey: "show:typed:s1", metadataId: "show-typed", seasonNumber: 1 });
	await client().insert(schema.episodes).values({
		id: "episode-typed",
		stableKey: "show:typed:s1e1",
		seasonId: "season-typed",
		title: "Pilot",
		episodeNumber: 1,
	});
	await client().insert(schema.mediaFiles).values({
		id: "file-show",
		libraryId: "lib-show",
		metadataId: "show-typed",
		episodeId: "episode-typed",
		fileName: "typed.mkv",
		filePath: "/tv/typed.mkv",
	});
	await complete({ session: "s-movie", metadataId: "movie-typed", mediaFileId: movieFile, createdAt: "2026-01-14T12:00:00.000Z" });
	await complete({ session: "s-show", metadataId: "show-typed", mediaFileId: "file-show", createdAt: "2026-01-14T12:00:00.000Z" });

	const movies = await discoverTop10Service.getTop10({ window: "week", type: "movie" }, NOW);
	const shows = await discoverTop10Service.getTop10({ window: "week", type: "tv_show" }, NOW);

	expect(movies.items.map((item) => item.metadata.id)).toEqual(["movie-typed"]);
	expect(shows.items.map((item) => item.metadata.id)).toEqual(["show-typed"]);
});

test("a title whose only media file is disabled is not ranked", async () => {
	const fileId = await seedMovie("movie-disabled");
	await complete({ session: "s-disabled", metadataId: "movie-disabled", mediaFileId: fileId, createdAt: "2026-01-14T12:00:00.000Z" });
	await client().update(schema.mediaFiles).set({ isEnabled: false }).where(eq(schema.mediaFiles.id, fileId));

	const result = await discoverTop10Service.getTop10({ window: "week" }, NOW);

	expect(result.items).toEqual([]);
});

test("narrows the card to exactly the requested fields", async () => {
	const fileId = await seedMovie("movie-narrow");
	await complete({ session: "s-narrow", metadataId: "movie-narrow", mediaFileId: fileId, createdAt: "2026-01-14T12:00:00.000Z" });

	const result = await discoverTop10Service.getTop10({ window: "week", fields: "id,title" }, NOW);

	expect(result.items.map((item) => [item.rank, item.plays, item.metadata.id, item.metadata.title])).toEqual([
		[1, 1, "movie-narrow", "movie-narrow"],
	]);
	expect(Object.keys(result.items[0]?.metadata ?? {})).toEqual(["id", "title"]);
});

test("keeps a requested content rating in its requested position", async () => {
	const fileId = await seedMovie("movie-rated");
	await client().update(schema.metadata).set({ contentRating: "PG" }).where(eq(schema.metadata.id, "movie-rated"));
	await complete({ session: "s-rated", metadataId: "movie-rated", mediaFileId: fileId, createdAt: "2026-01-14T12:00:00.000Z" });

	const result = await discoverTop10Service.getTop10({ window: "week", fields: "id,contentRating,title" }, NOW);
	const metadata = result.items[0]?.metadata;

	expect([metadata?.id, metadata?.contentRating, metadata?.title]).toEqual(["movie-rated", "PG", "movie-rated"]);
	expect(Object.keys(metadata ?? {})).toEqual(["id", "contentRating", "title"]);
});

test("strips a set content rating the narrow projection does not request", async () => {
	const fileId = await seedMovie("movie-ridealong");
	await client().update(schema.metadata).set({ contentRating: "PG" }).where(eq(schema.metadata.id, "movie-ridealong"));
	await complete({ session: "s-ridealong", metadataId: "movie-ridealong", mediaFileId: fileId, createdAt: "2026-01-14T12:00:00.000Z" });

	const result = await discoverTop10Service.getTop10({ window: "week", fields: "id,title" }, NOW);
	const metadata = result.items[0]?.metadata;

	expect([metadata?.id, metadata?.title]).toEqual(["movie-ridealong", "movie-ridealong"]);
	expect(Object.keys(metadata ?? {})).toEqual(["id", "title"]);
});

test("keeps a requested new-content badge in its requested position", async () => {
	const fileId = await seedMovie("movie-badge-early");
	await complete({ session: "s-badge-early", metadataId: "movie-badge-early", mediaFileId: fileId, createdAt: "2026-01-14T12:00:00.000Z" });

	const result = await discoverTop10Service.getTop10({ window: "week", fields: "id,newContent,title" }, NOW);
	const metadata = result.items[0]?.metadata;

	expect([metadata?.id, metadata?.title]).toEqual(["movie-badge-early", "movie-badge-early"]);
	expect(Object.keys(metadata ?? {})).toEqual(["id", "newContent", "title"]);
});

test("narrows explicit images to the requested image types", async () => {
	const fileId = await seedMovie("movie-images");
	await complete({ session: "s-images", metadataId: "movie-images", mediaFileId: fileId, createdAt: "2026-01-14T12:00:00.000Z" });
	await client()
		.insert(schema.images)
		.values([
			{
				id: "image-backdrop-narrow",
				stableKey: "backdrop:movie-images",
				localPath: "/images/movie-images-backdrop.jpg",
				contentType: "image/jpeg",
			},
			{
				id: "image-poster-narrow",
				stableKey: "poster:movie-images",
				localPath: "/images/movie-images-poster.jpg",
				contentType: "image/jpeg",
			},
		]);
	await client()
		.insert(schema.metadataImages)
		.values([
			{ metadataId: "movie-images", imageId: "image-backdrop-narrow", imageType: "backdrop" },
			{ metadataId: "movie-images", imageId: "image-poster-narrow", imageType: "poster" },
		]);

	const result = await discoverTop10Service.getTop10({ window: "week", fields: "id,images", imageTypes: "poster" }, NOW);

	expect(result.items[0]?.metadata.images.map((image) => [image.imageType, image.data?.id])).toEqual([["poster", "image-poster-narrow"]]);
});

test("a route call loads only the card relations its includes keep", async () => {
	const fileId = await seedMovie("movie-route-card");
	await complete({ session: "s-route-card", metadataId: "movie-route-card", mediaFileId: fileId, createdAt: "2026-01-14T12:00:00.000Z" });
	await client().insert(schema.genres).values({ id: "genre-drama", stableKey: "genre-drama", name: "Drama" });
	await client().insert(schema.metadataGenres).values({ metadataId: "movie-route-card", genreId: "genre-drama" });
	await client().insert(schema.images).values({
		id: "image-poster-route",
		stableKey: "poster:movie-route-card",
		localPath: "/images/movie-route-card.jpg",
		contentType: "image/jpeg",
	});
	await client()
		.insert(schema.metadataImages)
		.values({ metadataId: "movie-route-card", imageId: "image-poster-route", imageType: "poster" });
	await client()
		.insert(schema.metadataRatings)
		.values({ metadataId: "movie-route-card", source: "tmdb", value: 8, votes: 120, maxValue: 10 });

	const suppressed = await discoverTop10Service.getTop10({ window: "week", included: new Set() }, NOW);
	const suppressedMetadata = suppressed.items[0]?.metadata;

	expect(suppressedMetadata?.genres).toEqual([]);
	expect(suppressedMetadata?.images).toEqual([]);
	expect(suppressedMetadata?.rating).toEqual({ avgScore: 0, scores: [] });

	const withImages = await discoverTop10Service.getTop10({ window: "week", included: new Set(["images"]) }, NOW);
	const withImagesMetadata = withImages.items[0]?.metadata;

	expect(withImagesMetadata?.images.map((image) => [image.imageType, image.data?.id])).toEqual([["poster", "image-poster-route"]]);
	expect(withImagesMetadata?.genres).toEqual([]);
	expect(withImagesMetadata?.rating).toEqual({ avgScore: 0, scores: [] });
});

test("limit is clamped to 1–50", async () => {
	for (let index = 0; index < 51; index += 1) {
		const id = `movie-${String(index).padStart(2, "0")}`;
		const fileId = await seedMovie(id);
		await complete({ session: `s-${id}`, metadataId: id, mediaFileId: fileId, createdAt: "2026-01-14T12:00:00.000Z" });
	}

	const low = await discoverTop10Service.getTop10({ window: "week", limit: 0 }, NOW);
	const high = await discoverTop10Service.getTop10({ window: "week", limit: 100 }, NOW);

	expect(low.items.map((item) => item.metadata.id)).toEqual(["movie-00"]);
	expect(high.items).toHaveLength(50);
	expect(high.items[49]?.metadata.id).toBe("movie-49");
});
