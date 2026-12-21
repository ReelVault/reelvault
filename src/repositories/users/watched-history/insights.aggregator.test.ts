import { describe, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { insertProfiles, insertVerifiedUser } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { computeWrapped } from "./insights.aggregator";

const db = useTestDatabase();
const YEAR = 2026;
const PLAYS_PER_DAY = new Date(YEAR, 5, 1);

interface Play {
	mediaFileId: string;
	profileId: string;
	durationWatched: number;
}

/**
 * Eight movie titles and eight show titles; profile-1 has eight movie plays and
 * nine show plays (show-0 played twice), profile-2 one huge movie play, and
 * movie-0 also has a play outside the year - each one would change a count or
 * the top list if its filter were dropped.
 */
async function seedWrapped(): Promise<void> {
	const client = db.client();
	await insertVerifiedUser(client, "user-1", "Ann");
	await insertProfiles(client, [
		{ id: "profile-1", userId: "user-1", name: "Ann" },
		{ id: "profile-2", userId: "user-1", name: "Bob" },
	]);
	const [library] = await client
		.insert(schema.libraries)
		.values({ name: "Series", type: "tv_shows" })
		.returning({ id: schema.libraries.id });
	const plays: Play[] = [];
	const movieDurations = [700, 600, 500, 400, 300, 200, 100, 50];
	const movieMediaFileIds: string[] = [];
	for (const [index, duration] of movieDurations.entries()) {
		const mediaFileId = await insertMovieMediaFile(client, `/movies/movie-${index}.mkv`, `movie-${index}`);
		movieMediaFileIds.push(mediaFileId);
		plays.push({ mediaFileId, profileId: "profile-1", durationWatched: duration });
	}
	// A second play of a non-top title: the count follows plays, not distinct titles.
	plays.push({ mediaFileId: movieMediaFileIds[5]!, profileId: "profile-1", durationWatched: 10 });

	await client.insert(schema.metadata).values(
		Array.from({ length: 8 }, (_, index) => ({
			id: `show-${index}`,
			stableKey: `show-${index}`,
			title: `Show ${index}`,
			titleKey: `show-${index}`,
			sortTitleKey: `show-${index}`,
			type: "tv_show" as const,
			releaseDate: "2020-01-01",
			latestMediaCreatedAt: new Date(),
		})),
	);
	await client.insert(schema.seasons).values(
		Array.from({ length: 8 }, (_, index) => ({
			id: `season-${index}`,
			stableKey: `show-${index}-s1`,
			metadataId: `show-${index}`,
			seasonNumber: 1,
		})),
	);
	await client.insert(schema.episodes).values(
		Array.from({ length: 8 }, (_, index) => ({
			id: `episode-${index}`,
			stableKey: `show-${index}-s1e1`,
			seasonId: `season-${index}`,
			episodeNumber: 1,
			title: `Episode ${index}`,
		})),
	);
	const showDurations = [400, 400, 700, 600, 500, 300, 200, 100, 50];
	for (const [index, duration] of showDurations.entries()) {
		const titleIndex = index === 0 ? 0 : index - 1;
		const metadataId = `show-${titleIndex}`;
		const [inserted] = await client
			.insert(schema.mediaFiles)
			.values({
				libraryId: library!.id,
				metadataId,
				episodeId: `episode-${titleIndex}`,
				filePath: `/tv/${metadataId}-${index}.mkv`,
				fileName: `${metadataId}-${index}.mkv`,
			})
			.returning({ id: schema.mediaFiles.id });
		if (!inserted) throw new Error("Media file insert returned no row");

		plays.push({ mediaFileId: inserted.id, profileId: "profile-1", durationWatched: duration });
	}
	plays.push({ mediaFileId: plays[0]!.mediaFileId, profileId: "profile-2", durationWatched: 5000 });

	await client.insert(schema.watchedHistory).values(
		plays.map((play, index) => ({
			id: `play-${index}`,
			mediaFileId: play.mediaFileId,
			profileId: play.profileId,
			durationWatched: play.durationWatched,
			isFullWatch: false,
			watchedAt: PLAYS_PER_DAY,
		})),
	);
	// Outside the wrapped year: counted by neither profile's wrapped view.
	await client.insert(schema.watchedHistory).values({
		id: "play-outside",
		mediaFileId: plays[0]!.mediaFileId,
		profileId: "profile-1",
		durationWatched: 1000,
		isFullWatch: false,
		watchedAt: new Date(YEAR - 1, 5, 1),
	});
	db.sqlite().run("update metadata set content_rating = 'NC-17' where id = 'movie-0'");
}

describe("computeWrapped", () => {
	test("counts every play of the year while listing only the top titles", async () => {
		await seedWrapped();

		const wrapped = await computeWrapped(db.client(), {
			profileId: "profile-1",
			year: YEAR,
			contentRatingPolicy: undefined,
			concurrency: 1,
		});

		// Plays, not distinct titles: 9 movie plays over 8 titles (movie-5 twice), 9 show plays over 8 (show-0 twice).
		expect(wrapped.page.moviesWatchedCount).toBe(9);
		expect(wrapped.page.episodesWatchedCount).toBe(9);
		expect(wrapped.topMovies.map((row) => row.id)).toEqual(["movie-0", "movie-1", "movie-2", "movie-3", "movie-4"]);
		expect(wrapped.topShows.map((row) => row.id)).toEqual(["show-0", "show-1", "show-2", "show-3", "show-4"]);
	});

	test("keeps another profile's plays and plays outside the year out of the counts", async () => {
		await seedWrapped();

		const wrapped = await computeWrapped(db.client(), {
			profileId: "profile-2",
			year: YEAR,
			contentRatingPolicy: undefined,
			concurrency: 1,
		});

		expect(wrapped.page.moviesWatchedCount).toBe(1);
		expect(wrapped.page.episodesWatchedCount).toBe(0);
		expect(wrapped.topMovies.map((row) => row.id)).toEqual(["movie-0"]);
	});

	test("applies the content-rating ceiling to the counts and the lists", async () => {
		await seedWrapped();

		const wrapped = await computeWrapped(db.client(), {
			profileId: "profile-1",
			year: YEAR,
			contentRatingPolicy: { allowedRatings: ["R"], includeUnrated: true },
			concurrency: 1,
		});

		// movie-0 is NC-17: its play is counted by neither the totals nor the list (9 plays - 1).
		expect(wrapped.page.moviesWatchedCount).toBe(8);
		expect(wrapped.topMovies.map((row) => row.id)).toEqual(["movie-1", "movie-2", "movie-3", "movie-4", "movie-5"]);
	});
});
