import { describe, expect, test } from "bun:test";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { useTestDatabase } from "../../tests/helpers/test-database.helper";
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
