import { describe, expect, spyOn, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { insertPlaybackProgress, insertProfiles, insertUsers, insertWatchedHistory } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { findRandomPick } from "./discover-random.reader";
import { findUpcoming } from "./discover-upcoming.reader";

const db = useTestDatabase();

type Client = ReturnType<typeof db.client>;

async function seedLibrary(client: Client): Promise<void> {
	await client.insert(schema.libraries).values({ id: "discover-lib", name: "Discover", type: "movies" });
}

async function seedMovie(client: Client, id: string, releaseDate: string): Promise<void> {
	await client.insert(schema.metadata).values({ id, stableKey: id, title: `${id} title`, type: "movie", releaseDate });
	await client.insert(schema.movies).values({ id: `movie-${id}`, stableKey: `movie-${id}`, metadataId: id });
}

async function seedShow(client: Client, id: string): Promise<void> {
	await client.insert(schema.metadata).values({ id, stableKey: id, title: `${id} title`, type: "tv_show", releaseDate: "2019-01-01" });
	await client.insert(schema.seasons).values({ id: `season-${id}`, stableKey: `season-${id}`, metadataId: id, seasonNumber: 2 });
}

async function seedEpisode(
	client: Client,
	episode: { showId: string; id: string; number: number; airDate: string; title: string | null },
): Promise<void> {
	await client.insert(schema.episodes).values({
		id: episode.id,
		stableKey: episode.id,
		seasonId: `season-${episode.showId}`,
		episodeNumber: episode.number,
		absoluteNumber: 9,
		title: episode.title,
		airDate: episode.airDate,
	});
}

async function seedFile(
	client: Client,
	id: string,
	refs: { metadataId: string; movieId?: string | undefined; episodeId?: string | undefined },
): Promise<void> {
	await client.insert(schema.mediaFiles).values({
		id,
		libraryId: "discover-lib",
		metadataId: refs.metadataId,
		movieId: refs.movieId,
		episodeId: refs.episodeId,
		fileName: `${id}.mkv`,
		filePath: `/media/${id}.mkv`,
	});
}

const pick = { unwatched: false, profileId: "discover-profile" } as const;
const june = { from: "2024-01-01", to: "2024-12-31", page: 1, limit: 10 } as const;

describe("random discover cards", () => {
	test("a random movie keeps the full release timestamp and reports itself available", async () => {
		const client = db.client();
		await seedLibrary(client);
		await seedMovie(client, "rand-movie", "2024-03-15T22:30:00Z");
		await client.insert(schema.images).values({
			id: "rand-poster",
			stableKey: "rand-poster",
			localPath: "/images/rand-poster.jpg",
			contentType: "image/jpeg",
		});
		await client.insert(schema.metadataImages).values({ metadataId: "rand-movie", imageId: "rand-poster", imageType: "poster" });
		await seedFile(client, "rand-movie-file", { metadataId: "rand-movie", movieId: "movie-rand-movie" });

		const card = findRandomPick({ ...pick, type: "movie" });

		expect(card).toEqual({
			id: "rand-movie",
			type: "movie",
			title: "rand-movie title",
			subtitle: null,
			imagePath: "/v1/images/rand-poster",
			year: 2024,
			airDate: "2024-03-15T22:30:00Z",
			seasonNumber: null,
			episodeNumber: null,
			absoluteNumber: null,
			available: true,
		});
	});

	test("a random episode keeps the full air timestamp and an untitled fallback name", async () => {
		const client = db.client();
		await seedLibrary(client);
		await seedShow(client, "rand-show");
		await seedEpisode(client, { showId: "rand-show", id: "rand-episode", number: 7, airDate: "2024-04-20T12:00:00Z", title: null });
		await seedFile(client, "rand-episode-file", { metadataId: "rand-show", episodeId: "rand-episode" });

		const card = findRandomPick({ ...pick, type: "episode" });

		expect(card).toEqual({
			id: "rand-episode",
			type: "episode",
			title: "Episode 7",
			subtitle: "rand-show title",
			imagePath: null,
			year: 2019,
			airDate: "2024-04-20T12:00:00Z",
			seasonNumber: 2,
			episodeNumber: 7,
			absoluteNumber: 9,
			available: true,
		});
	});
});

describe("random pick filters", () => {
	test("a random movie never picks a title without a playable file", async () => {
		const client = db.client();
		await seedLibrary(client);
		for (let index = 0; index < 40; index++) {
			await seedMovie(client, `rand-no-file-${index}`, "2020-01-01");
		}
		await seedMovie(client, "rand-playable", "2021-02-03");
		await seedFile(client, "rand-playable-file", { metadataId: "rand-playable", movieId: "movie-rand-playable" });

		const ids = Array.from({ length: 20 }, () => findRandomPick({ ...pick, type: "movie" })?.id);

		expect(ids).toEqual(Array.from({ length: 20 }, () => "rand-playable"));
	});

	test("an unwatched pick excludes history and saved progress for the active profile", async () => {
		const client = db.client();
		await seedLibrary(client);
		await insertUsers(client, { id: "rand-user", name: "Discover", email: "discover@example.com", emailVerified: true });
		await insertProfiles(client, { id: pick.profileId, name: "Discover", userId: "rand-user" });
		await seedMovie(client, "rand-history", "2020-01-01");
		await seedMovie(client, "rand-progress", "2020-01-02");
		await seedMovie(client, "rand-clean", "2020-01-03");
		await seedFile(client, "rand-history-file", { metadataId: "rand-history", movieId: "movie-rand-history" });
		await seedFile(client, "rand-progress-file", { metadataId: "rand-progress", movieId: "movie-rand-progress" });
		await seedFile(client, "rand-clean-file", { metadataId: "rand-clean", movieId: "movie-rand-clean" });
		await insertWatchedHistory(client, {
			id: "rand-watched-history",
			profileId: pick.profileId,
			mediaFileId: "rand-history-file",
			watchedAt: new Date("2026-01-02T00:00:00.000Z"),
		});
		await insertPlaybackProgress(client, {
			id: "rand-progress-row",
			profileId: pick.profileId,
			mediaFileId: "rand-progress-file",
			position: 60,
			duration: 120,
		});

		const ids = Array.from({ length: 20 }, () => findRandomPick({ ...pick, type: "movie", unwatched: true })?.id);

		expect(ids).toEqual(Array.from({ length: 20 }, () => "rand-clean"));
	});

	test("an episode pick honors the library and genre filters", async () => {
		const client = db.client();
		await seedLibrary(client);
		await client.insert(schema.libraries).values({ id: "rand-other-lib", name: "Other", type: "tv_shows" });
		await seedShow(client, "rand-tagged-show");
		await seedShow(client, "rand-plain-show");
		await seedEpisode(client, {
			showId: "rand-tagged-show",
			id: "rand-tagged-episode",
			number: 1,
			airDate: "2024-01-01",
			title: "Tagged",
		});
		await seedEpisode(client, {
			showId: "rand-plain-show",
			id: "rand-plain-episode",
			number: 1,
			airDate: "2024-01-01",
			title: "Plain",
		});
		await client.insert(schema.mediaFiles).values({
			id: "rand-tagged-file",
			libraryId: "rand-other-lib",
			metadataId: "rand-tagged-show",
			episodeId: "rand-tagged-episode",
			fileName: "tagged.mkv",
			filePath: "/tagged.mkv",
		});
		await seedFile(client, "rand-plain-file", { metadataId: "rand-plain-show", episodeId: "rand-plain-episode" });
		await client.insert(schema.genres).values({ id: "rand-genre", stableKey: "rand-genre", name: "Tagged" });
		await client.insert(schema.metadataGenres).values({ metadataId: "rand-tagged-show", genreId: "rand-genre" });

		const ids = Array.from(
			{ length: 20 },
			() => findRandomPick({ ...pick, type: "episode", libraryId: "rand-other-lib", genreId: "rand-genre" })?.id,
		);

		expect(ids).toEqual(Array.from({ length: 20 }, () => "rand-tagged-episode"));
	});

	test("a sparse candidate set still picks through the full scan after probes miss", async () => {
		const client = db.client();
		await seedLibrary(client);
		for (let index = 0; index < 40; index++) {
			await seedMovie(client, `rand-scan-decoy-${index}`, "2020-01-01");
		}
		await seedMovie(client, "rand-scan-pick", "2021-02-03");
		await seedFile(client, "rand-scan-file", { metadataId: "rand-scan-pick", movieId: "movie-rand-scan-pick" });
		let probes = 0;
		const random = spyOn(Math, "random").mockImplementation(() => {
			probes++;
			return 0;
		});
		try {
			const card = findRandomPick({ ...pick, type: "movie" });

			expect(card?.id).toBe("rand-scan-pick");
			expect(probes).toBe(256);
		} finally {
			random.mockRestore();
		}
	});
});

describe("random pick probe budget", () => {
	test("a dense genre-filtered pick returns the tagged row the second probe lands on", async () => {
		const client = db.client();
		await seedLibrary(client);
		await seedMovie(client, "budget-plain-a", "2020-01-01");
		await seedMovie(client, "budget-tagged", "2021-02-03");
		await seedMovie(client, "budget-plain-b", "2022-03-04");
		await seedFile(client, "budget-plain-a-file", { metadataId: "budget-plain-a", movieId: "movie-budget-plain-a" });
		await seedFile(client, "budget-tagged-file", { metadataId: "budget-tagged", movieId: "movie-budget-tagged" });
		await seedFile(client, "budget-plain-b-file", { metadataId: "budget-plain-b", movieId: "movie-budget-plain-b" });
		await client.insert(schema.genres).values({ id: "budget-genre", stableKey: "budget-genre", name: "Tagged" });
		await client.insert(schema.metadataGenres).values({ metadataId: "budget-tagged", genreId: "budget-genre" });
		const values = [0, 0.5];
		let probes = 0;
		const random = spyOn(Math, "random").mockImplementation(() => {
			const value = values[probes] ?? 0;
			probes++;
			return value;
		});
		try {
			const card = findRandomPick({ ...pick, type: "movie", libraryId: "discover-lib", genreId: "budget-genre" });

			expect(card).toEqual({
				id: "budget-tagged",
				type: "movie",
				title: "budget-tagged title",
				subtitle: null,
				imagePath: null,
				year: 2021,
				airDate: "2021-02-03",
				seasonNumber: null,
				episodeNumber: null,
				absoluteNumber: null,
				available: true,
			});
			expect(probes).toBe(2);
		} finally {
			random.mockRestore();
		}
	});

	test("a sparse pick keeps probing past 24 misses and returns the candidate the 30th probe lands on", async () => {
		const client = db.client();
		await seedLibrary(client);
		for (let index = 0; index < 40; index++) {
			await seedMovie(client, `budget-decoy-${index}`, "2020-01-01");
		}
		await seedMovie(client, "budget-only-pick", "2021-02-03");
		await seedFile(client, "budget-only-file", { metadataId: "budget-only-pick", movieId: "movie-budget-only-pick" });
		const values = [...Array.from({ length: 29 }, () => 0), 0.98];
		let probes = 0;
		const random = spyOn(Math, "random").mockImplementation(() => {
			const value = values[probes] ?? 0;
			probes++;
			return value;
		});
		try {
			const card = findRandomPick({ ...pick, type: "movie" });

			expect(card?.id).toBe("budget-only-pick");
			expect(probes).toBe(30);
		} finally {
			random.mockRestore();
		}
	});

	test("an empty candidate set returns no card after the probe budget and the full scan", async () => {
		const client = db.client();
		await seedLibrary(client);
		for (let index = 0; index < 5; index++) {
			await seedMovie(client, `budget-empty-${index}`, "2020-01-01");
		}
		let probes = 0;
		const random = spyOn(Math, "random").mockImplementation(() => {
			probes++;
			return 0;
		});
		try {
			const card = findRandomPick({ ...pick, type: "movie" });

			expect(card).toBeNull();
			expect(probes).toBe(256);
		} finally {
			random.mockRestore();
		}
	});
});

describe("upcoming discover cards", () => {
	test("an upcoming movie truncates the air date and reports a playable file as available", async () => {
		const client = db.client();
		await seedLibrary(client);
		await seedMovie(client, "up-movie-early", "2024-06-01T09:00:00Z");
		await seedMovie(client, "up-movie-late", "2024-08-02T09:00:00Z");
		await seedFile(client, "up-early-file", { metadataId: "up-movie-early", movieId: "movie-up-movie-early" });
		await seedFile(client, "up-late-file", { metadataId: "up-movie-late", movieId: "movie-up-movie-late" });

		const { items, total } = findUpcoming({ ...june, type: "movie" });

		expect(total).toBe(2);
		expect(items).toEqual([
			{
				id: "up-movie-early",
				type: "movie",
				title: "up-movie-early title",
				subtitle: null,
				imagePath: null,
				year: 2024,
				airDate: "2024-06-01",
				seasonNumber: null,
				episodeNumber: null,
				absoluteNumber: null,
				available: true,
			},
			{
				id: "up-movie-late",
				type: "movie",
				title: "up-movie-late title",
				subtitle: null,
				imagePath: null,
				year: 2024,
				airDate: "2024-08-02",
				seasonNumber: null,
				episodeNumber: null,
				absoluteNumber: null,
				available: true,
			},
		]);
	});

	test("an upcoming episode is unavailable when only another episode has a file", async () => {
		const client = db.client();
		await seedLibrary(client);
		await seedShow(client, "up-show");
		await seedEpisode(client, { showId: "up-show", id: "up-episode", number: 7, airDate: "2024-07-04T23:30:00Z", title: "Finale" });
		await seedEpisode(client, { showId: "up-show", id: "up-other-episode", number: 6, airDate: "2023-03-01", title: "Earlier" });
		await seedFile(client, "up-series-file", { metadataId: "up-show", episodeId: "up-other-episode" });

		const { items, total } = findUpcoming({ ...june, type: "episode" });

		expect(total).toBe(1);
		expect(items).toEqual([
			{
				id: "up-episode",
				type: "episode",
				title: "Finale",
				subtitle: "up-show title",
				imagePath: null,
				year: 2019,
				airDate: "2024-07-04",
				seasonNumber: 2,
				episodeNumber: 7,
				absoluteNumber: 9,
				available: false,
			},
		]);
	});
});
