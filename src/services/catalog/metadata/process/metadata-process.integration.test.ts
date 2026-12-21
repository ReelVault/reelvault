import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { providerService } from "@/plugins/capabilities/provider.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { pluginHookBus } from "@/system/extensions/plugin.hooks";
import { isNullish } from "@/utils/types/type.utils";
import type { ImageProcessingData } from "@/workers/definitions/images/image-processing.worker";

import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import {
	insertEpisodes,
	insertMetadata,
	insertMetadataProviders,
	insertProviders,
	insertSeasons,
	selectEpisodes,
	selectMetadata,
	selectMovies,
	selectPeople,
	selectSeasons,
} from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { MetadataProcess } from "./metadata-process.service";
import type { MetadataProcessResult } from "./metadata-process.types";

// Imports persist to the migrated test database. Only the external providers, the
// plugin hook/event buses and the image worker queue are stubbed.
const db = useTestDatabase();
const stubs: MethodStub[] = [];

let providerAggregated: unknown;
let namedMatch: unknown;
let seasonLinks: unknown[] = [];
let episodeLinks: unknown[] = [];
const namedLookups: string[] = [];
const titleSearches: string[] = [];
const episodeRequests: number[] = [];

const defaultAggregated = {
	primaryProviderId: "test-provider",
	metadata: {
		externalId: "external-1",
		title: "Raw title",
		releaseDate: "2024-01-01",
		posterPath: "https://images.test/poster.jpg",
	},
	providers: [{ providerId: "test-provider", externalId: "external-1" }],
	matchScore: 1,
};

beforeEach(() => {
	providerAggregated = defaultAggregated;
	namedMatch = undefined;
	seasonLinks = [];
	episodeLinks = [];
	namedLookups.splice(0);
	titleSearches.splice(0);
	episodeRequests.splice(0);

	stubs.push(
		stubMethod(providerService, "fetchAggregatedDetails", () => {
			titleSearches.push("search");

			return Promise.resolve(providerAggregated);
		}),
		stubMethod(providerService, "fetchAggregatedDetailsByProvider", (_providerId: string, _type: string, externalId: string) => {
			namedLookups.push(externalId);

			return Promise.resolve(namedMatch);
		}),
		stubMethod(providerService, "fetchSeasonFromLinks", () => Promise.resolve(seasonLinks)),
		stubMethod(providerService, "fetchEpisodeFromLinks", (_links: unknown, _season: number, episodeNumber: number) => {
			episodeRequests.push(episodeNumber);

			return Promise.resolve(episodeLinks);
		}),
	);
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

function importer(enqueued: ImageProcessingData[] = []): MetadataProcess {
	return new MetadataProcess(
		(data) => {
			enqueued.push(data);

			return Promise.resolve();
		},
		(entries) => {
			enqueued.push(...entries);

			return Promise.resolve();
		},
	);
}

/** An importer that records single enqueues and each batch separately, so a test can pin the batch shape itself. */
function batchImporter(single: ImageProcessingData[], batches: ImageProcessingData[][]): MetadataProcess {
	return new MetadataProcess(
		(data) => {
			single.push(data);

			return Promise.resolve();
		},
		(entries) => {
			batches.push([...entries]);

			return Promise.resolve();
		},
	);
}

/** The stored people rows keyed by the provider id the cast named. */
async function storedPersonIdByExternalId(): Promise<Map<string, string>> {
	const personIdByExternalId = new Map<string, string>();
	for (const person of await selectPeople(db.client())) {
		if (!isNullish(person.providerExternalId)) personIdByExternalId.set(person.providerExternalId, person.id);
	}

	return personIdByExternalId;
}

function storedPersonId(personIdByExternalId: Map<string, string>, externalId: string): string {
	const personId = personIdByExternalId.get(externalId);
	if (isNullish(personId)) throw new Error(`The import must store person ${externalId}`);

	return personId;
}

async function storedTitles(): Promise<string[]> {
	const rows = await selectMetadata(db.client());

	return rows.map((row) => row.title).toSorted();
}

/** The ids of the rows an import stored, read back from the database: the import's result must name them. */
async function storedRowIds(): Promise<MetadataProcessResult> {
	const [metadata] = await selectMetadata(db.client());
	const [movie] = await selectMovies(db.client());
	const [episode] = await selectEpisodes(db.client());
	if (isNullish(metadata)) throw new Error("The import stored no metadata row");

	return { metadataId: metadata.id, movieId: movie?.id ?? null, episodeId: episode?.id ?? null };
}

const SHOW_ID = "show-sidecar";
const SEASON_1_KEY = "v1:local:736561736f6e:73686f772d736964656361722d6b65793a31";
const SEASON_2_KEY = "v1:local:736561736f6e:73686f772d736964656361722d6b65793a32";
const EPISODE_S1E3_KEY =
	"v1:local:657069736f6465:76313a6c6f63616c3a3733363536313733366636653a3733363836663737326437333639363436353633363137323264366236353739336133313a726567756c61723a33";
const EPISODE_S2E1_KEY =
	"v1:local:657069736f6465:76313a6c6f63616c3a3733363536313733366636653a3733363836663737326437333639363436353633363137323264366236353739336133323a726567756c61723a31";

/** A stored show linked to tmdb 777, the id the sidecar cases below name. */
async function seedStoredShow(): Promise<void> {
	const [provider] = await insertProviders(db.client(), {
		stableKey: "tmdb:777",
		name: "tmdb",
		entityType: "tv_show",
		externalId: "777",
	});
	if (!provider) throw new Error("The provider fixture must insert a row");
	await insertMetadata(db.client(), {
		id: SHOW_ID,
		stableKey: "show-sidecar-key",
		title: "Stored Show",
		type: "tv_show",
		releaseDate: "2020-01-01",
	});
	await insertMetadataProviders(db.client(), { metadataId: SHOW_ID, providerId: provider.id });
}

describe("MetadataProcess provider lookup", () => {
	test("a TMDB id from the sidecar fetches that title before any title search", async () => {
		namedMatch = {
			primaryProviderId: "tmdb",
			metadata: { externalId: "329", title: "Jurassic Park", releaseDate: "1993-06-11" },
			providers: [{ providerId: "tmdb", externalId: "329" }],
			matchScore: 1,
		};

		const result = await importer().checkMetadata({
			type: "movie",
			parsed: { type: "movie", title: "Jurassic Park", year: 1993 },
			sidecar: { identifiers: { tmdb: "329" } },
		});

		expect(namedLookups).toEqual(["329"]);
		expect(titleSearches).toEqual([]);
		expect(await storedTitles()).toEqual(["Jurassic Park"]);
		expect(result).toEqual(await storedRowIds());
	});

	test("an id the provider does not know falls back to the title search", async () => {
		const result = await importer().checkMetadata({
			type: "movie",
			parsed: { type: "movie", title: "Jurassic Park", year: 1993 },
			sidecar: { identifiers: { tmdb: "999" } },
		});

		expect(namedLookups).toEqual(["999"]);
		expect(titleSearches).toEqual(["search"]);
		expect(await storedTitles()).toEqual(["Raw title"]);
		expect(result).toEqual(await storedRowIds());
	});

	test("a sidecar identifier resolves the row an earlier import created, without touching providers", async () => {
		providerAggregated = {
			primaryProviderId: "imdb",
			metadata: { externalId: "tt123", title: "Known film", releaseDate: "2020-01-01" },
			providers: [{ providerId: "imdb", externalId: "tt123" }],
			matchScore: 1,
		};
		const first = await importer().checkMetadata({ type: "movie", parsed: { type: "movie", title: "Known film" } });
		namedLookups.splice(0);
		titleSearches.splice(0);

		const second = await importer().checkMetadata({
			type: "movie",
			parsed: { type: "movie", title: "Filename garbage" },
			sidecar: { identifiers: { imdb: "tt123" }, title: "Sidecar title", year: 2020 },
		});

		expect(second).toEqual(first);
		expect(titleSearches).toEqual([]);
		expect(namedLookups).toEqual([]);
		expect(await storedTitles()).toEqual(["Known film"]);
	});
});

describe("MetadataProcess persistence and side effects", () => {
	test("persists the hook's title, creates the movie, queues artwork and publishes metadata.saved after the row exists", async () => {
		// Each published event checks, at publish time, that its metadata row is already stored.
		const rowsAtPublish: Array<Promise<number>> = [];
		const unsubscribeHook = pluginHookBus.register("org.example.normalizer", "beforeMetadataSave", ({ candidate }) => ({
			...candidate,
			title: "Normalized title",
		}));
		stubs.push(
			{ calls: [], restore: unsubscribeHook },
			stubMethod(pluginEventBus, "publish", (event: string, payload: { metadataId?: string }) => {
				if (event !== "metadata.saved" || !payload.metadataId) return;
				rowsAtPublish.push(selectMetadata(db.client()).then((rows) => rows.filter((row) => row.id === payload.metadataId).length));
			}),
		);
		providerAggregated = {
			...defaultAggregated,
			metadata: {
				...defaultAggregated.metadata,
				cast: Array.from({ length: 30 }, (_, index) => ({
					id: `person-${index}`,
					name: `Person ${index}`,
					role: "Actor",
					profilePath: `https://images.test/${index}.jpg`,
				})),
			},
		};
		const enqueued: ImageProcessingData[] = [];

		const result = await importer(enqueued).checkMetadata({ type: "movie", parsed: { type: "movie", title: "Raw title" } });

		expect(result).toEqual(await storedRowIds());
		expect(await storedTitles()).toEqual(["Normalized title"]);
		expect(await selectMovies(db.client())).toHaveLength(1);
		expect(rowsAtPublish).toHaveLength(1);
		expect(await Promise.all(rowsAtPublish)).toEqual([1]);
		expect(enqueued.filter((image) => image.kind === "person")).toHaveLength(25);
	});

	test("creates metadata offline from the sidecar payload when providers find nothing", async () => {
		providerAggregated = null;
		const enqueued: ImageProcessingData[] = [];

		const result = await importer(enqueued).checkMetadata({
			type: "movie",
			parsed: { type: "movie", title: "Backrooms.2026" },
			sidecar: {
				identifiers: { imdb: "tt999", tmdb: "42" },
				title: "Backrooms",
				year: 2026,
				releaseDate: "2026-01-15",
				posterPath: "/media/Backrooms/folder.jpg",
				genres: ["Horror", "Mystery"],
			},
		});

		expect(result).toEqual(await storedRowIds());
		expect(await storedTitles()).toEqual(["Backrooms"]);
		const metadataImages = enqueued.find((image) => image.kind === "metadata");
		const urls = (metadataImages?.urls ?? []) as Array<{ type: string; url?: string }>;
		expect(urls.find((url) => url.type === "poster")?.url).toBe("/media/Backrooms/folder.jpg");
	});
});

describe("MetadataProcess person artwork batches", () => {
	test("queues the portraits of a new title in one batch in cast order, skipping credits without a profile", async () => {
		providerAggregated = {
			...defaultAggregated,
			metadata: {
				...defaultAggregated.metadata,
				cast: [
					{ id: "person-1", name: "Person One", role: "Actor" },
					{ id: "person-2", name: "Person Two", role: "Actor", profilePath: "https://images.test/person-2.jpg" },
					{ id: "person-3", name: "Person Three", role: "Actor" },
					{ id: "person-1", name: "Person One", role: "Doctor", profilePath: "https://images.test/person-1.jpg" },
					{ id: "person-2", name: "Person Two", role: "Narrator", profilePath: "https://images.test/person-2-duplicate.jpg" },
					{ id: "person-4", name: "Person Four", role: "Actor", profilePath: "https://images.test/person-4.jpg" },
				],
			},
		};
		const single: ImageProcessingData[] = [];
		const batches: ImageProcessingData[][] = [];

		await batchImporter(single, batches).checkMetadata({ type: "movie", parsed: { type: "movie", title: "Raw title" } });

		const personIdByExternalId = await storedPersonIdByExternalId();
		expect(single.filter((image) => image.kind === "person")).toEqual([]);
		expect(batches).toEqual([
			[
				{ kind: "person", personId: storedPersonId(personIdByExternalId, "person-1"), urls: "https://images.test/person-1.jpg" },
				{ kind: "person", personId: storedPersonId(personIdByExternalId, "person-2"), urls: "https://images.test/person-2.jpg" },
				{ kind: "person", personId: storedPersonId(personIdByExternalId, "person-4"), urls: "https://images.test/person-4.jpg" },
			],
		]);
	});

	test("queues no person batch for a new title whose credits carry no profile", async () => {
		providerAggregated = {
			...defaultAggregated,
			metadata: {
				...defaultAggregated.metadata,
				cast: [
					{ id: "person-1", name: "Person One", role: "Actor" },
					{ id: "person-2", name: "Person Two", role: "Actor" },
				],
			},
		};
		const single: ImageProcessingData[] = [];
		const batches: ImageProcessingData[][] = [];

		await batchImporter(single, batches).checkMetadata({ type: "movie", parsed: { type: "movie", title: "Raw title" } });

		expect(batches).toEqual([]);
		expect(single.filter((image) => image.kind === "person")).toEqual([]);
	});

	test("queues at most twenty-five person portraits in the batch of a new title", async () => {
		providerAggregated = {
			...defaultAggregated,
			metadata: {
				...defaultAggregated.metadata,
				cast: Array.from({ length: 30 }, (_, index) => ({
					id: `person-${index}`,
					name: `Person ${index}`,
					role: "Actor",
					profilePath: `https://images.test/person-${index}.jpg`,
				})),
			},
		};
		const single: ImageProcessingData[] = [];
		const batches: ImageProcessingData[][] = [];

		await batchImporter(single, batches).checkMetadata({ type: "movie", parsed: { type: "movie", title: "Raw title" } });

		const personIdByExternalId = await storedPersonIdByExternalId();
		const [batch] = batches;
		expect(batches).toHaveLength(1);
		expect(batch).toHaveLength(25);
		expect(batch?.[0]).toEqual({
			kind: "person",
			personId: storedPersonId(personIdByExternalId, "person-0"),
			urls: "https://images.test/person-0.jpg",
		});
		expect(batch?.[24]).toEqual({
			kind: "person",
			personId: storedPersonId(personIdByExternalId, "person-24"),
			urls: "https://images.test/person-24.jpg",
		});
	});
});

describe("MetadataProcess tv imports", () => {
	test("offline tv import stores the season and episode named by the sidecar and queues their artwork", async () => {
		providerAggregated = null;
		const enqueued: ImageProcessingData[] = [];

		const result = await importer(enqueued).checkMetadata({
			type: "tv_show",
			parsed: { type: "tv_show", title: "filename", season: 1, episode: 3 },
			sidecar: {
				identifiers: { tmdb: "777" },
				title: "Alien: Earth",
				year: 2025,
				seasonName: "Season One",
				seasonPosterPath: "/media/Alien/season01-poster.jpg",
				episodeName: "In Space, No One…",
				episodeThumbnailPath: "/media/Alien/e03-thumb.jpg",
			},
		});

		expect(result).toEqual(await storedRowIds());
		const [season] = await selectSeasons(db.client());
		const [episode] = await selectEpisodes(db.client());
		expect(season?.name).toBe("Season One");
		expect(episode?.title).toBe("In Space, No One…");
		expect(enqueued.find((image) => image.kind === "season")?.urls).toBe("/media/Alien/season01-poster.jpg");
		expect(enqueued.find((image) => image.kind === "episode")?.urls).toBe("/media/Alien/e03-thumb.jpg");
	});

	test("a second episode of a local show keeps its own sidecar episode title", async () => {
		providerAggregated = null;
		await importer().checkMetadata({
			type: "tv_show",
			parsed: { type: "tv_show", title: "filename", season: 1, episode: 3 },
			sidecar: { identifiers: {}, title: "Alien: Earth", year: 2025, seasonName: "Season One", episodeName: "In Space" },
		});

		await importer().checkMetadata({
			type: "tv_show",
			parsed: { type: "tv_show", title: "filename", season: 1, episode: 4 },
			sidecar: { identifiers: {}, title: "Alien: Earth", year: 2025, seasonName: "Season One", episodeName: "The Long Dark" },
		});

		expect(await storedTitles()).toEqual(["Alien: Earth"]);
		const titles = (await selectEpisodes(db.client())).map((row) => ({ title: row.title, number: row.episodeNumber }));
		expect(titles.toSorted((a, b) => a.number - b.number)).toEqual([
			{ title: "In Space", number: 3 },
			{ title: "The Long Dark", number: 4 },
		]);
	});

	test("the single-episode endpoint supplies the overview when the season listing omits it", async () => {
		providerAggregated = {
			primaryProviderId: "test-provider",
			metadata: { externalId: "show-1", title: "Show", releaseDate: "2025-01-01" },
			providers: [{ providerId: "test-provider", externalId: "show-1" }],
			matchScore: 1,
		};
		seasonLinks = [
			{
				providerId: "test-provider",
				metadata: {
					externalId: "season-1",
					seasonNumber: 1,
					name: "Season One",
					episodes: [{ externalId: "episode-3", seasonNumber: 1, episodeNumber: 3, name: "Listed without overview" }],
				},
			},
		];
		episodeLinks = [
			{
				providerId: "test-provider",
				metadata: {
					externalId: "episode-3",
					seasonNumber: 1,
					episodeNumber: 3,
					name: "Listed without overview",
					overview: "The full overview from the single-episode endpoint",
				},
			},
		];

		await importer().checkMetadata({
			type: "tv_show",
			parsed: { type: "tv_show", title: "filename", season: 1, episode: 3 },
		});

		expect(episodeRequests).toEqual([3]);
		const [episode] = await selectEpisodes(db.client());
		expect(episode?.overview).toBe("The full overview from the single-episode endpoint");
	});
});

describe("MetadataProcess sidecar tv imports", () => {
	test("returns the stored episode for a sidecar id without queueing its artwork again", async () => {
		await seedStoredShow();
		await insertSeasons(db.client(), [
			{ id: "season-sidecar-1", stableKey: SEASON_1_KEY, metadataId: SHOW_ID, seasonNumber: 1, name: "Stored Season" },
		]);
		await insertEpisodes(db.client(), [
			{
				id: "episode-sidecar-s1e3",
				stableKey: EPISODE_S1E3_KEY,
				seasonId: "season-sidecar-1",
				episodeNumber: 3,
				title: "Stored Pilot",
				overview: "stored overview",
			},
		]);
		const enqueued: ImageProcessingData[] = [];

		const result = await importer(enqueued).checkMetadata({
			type: "tv_show",
			parsed: { type: "tv_show", title: "filename", season: 1, episode: 3 },
			sidecar: {
				identifiers: { tmdb: "777" },
				seasonName: "Other Season",
				seasonPosterPath: "/media/Show/other-season.jpg",
				episodeName: "Other Episode",
				episodeThumbnailPath: "/media/Show/other-thumb.jpg",
			},
		});

		expect(result).toEqual({ metadataId: "show-sidecar", movieId: null, episodeId: "episode-sidecar-s1e3" });
		expect(enqueued).toEqual([]);
		expect(titleSearches).toEqual([]);
		const [season] = await selectSeasons(db.client());
		expect(season?.name).toBe("Stored Season");
		const [episode] = await selectEpisodes(db.client());
		expect(episode?.title).toBe("Stored Pilot");
		expect(episode?.overview).toBe("stored overview");
	});

	test("returns the season 2 episode when season 1 was never stored", async () => {
		await seedStoredShow();
		await insertSeasons(db.client(), [
			{ id: "season-sidecar-2", stableKey: SEASON_2_KEY, metadataId: SHOW_ID, seasonNumber: 2, name: "Stored Season Two" },
		]);
		await insertEpisodes(db.client(), [
			{
				id: "episode-sidecar-s2e1",
				stableKey: EPISODE_S2E1_KEY,
				seasonId: "season-sidecar-2",
				episodeNumber: 1,
				title: "Stored Return",
			},
		]);
		const enqueued: ImageProcessingData[] = [];

		const result = await importer(enqueued).checkMetadata({
			type: "tv_show",
			parsed: { type: "tv_show", title: "filename", season: 2, episode: 1 },
			sidecar: {
				identifiers: { tmdb: "777" },
				seasonPosterPath: "/media/Show/season2-poster.jpg",
				episodeThumbnailPath: "/media/Show/s02e01-thumb.jpg",
			},
		});

		expect(result).toEqual({ metadataId: "show-sidecar", movieId: null, episodeId: "episode-sidecar-s2e1" });
		expect(enqueued).toEqual([]);
		const seasons = await selectSeasons(db.client());
		expect(seasons.map((row) => row.name)).toEqual(["Stored Season Two"]);
	});
});

describe("MetadataProcess sidecar tv episode creation", () => {
	test("does not reuse a special episode carrying the same number", async () => {
		await seedStoredShow();
		await insertSeasons(db.client(), [
			{ id: "season-sidecar-1", stableKey: SEASON_1_KEY, metadataId: SHOW_ID, seasonNumber: 1, name: "Stored Season" },
		]);
		await insertEpisodes(db.client(), [
			{
				id: "episode-sidecar-special",
				stableKey: "v1:local:736561736f6e:7370656369616c2d6b65793a31",
				seasonId: "season-sidecar-1",
				episodeNumber: 4,
				episodeType: "special",
				title: "Stored Special",
			},
		]);
		const enqueued: ImageProcessingData[] = [];

		const result = await importer(enqueued).checkMetadata({
			type: "tv_show",
			parsed: { type: "tv_show", title: "filename", season: 1, episode: 4 },
			sidecar: {
				identifiers: { tmdb: "777" },
				seasonPosterPath: "/media/Show/season1-poster.jpg",
				episodeName: "The Regular Fourth",
				episodeThumbnailPath: "/media/Show/e04-thumb.jpg",
			},
		});

		if (!result) throw new Error("The import must resolve a result");

		const episodes = await selectEpisodes(db.client());
		const created = episodes.find((row) => row.episodeType === "regular");
		if (!created) throw new Error("The import must store the regular episode");
		expect(created.episodeNumber).toBe(4);
		expect(created.title).toBe("The Regular Fourth");
		expect(result.episodeId).toBe(created.id);
		expect(result.episodeId).not.toBe("episode-sidecar-special");
		expect(enqueued.find((image) => image.kind === "episode")?.urls).toBe("/media/Show/e04-thumb.jpg");
	});

	test("creates the missing episode when its season is stored", async () => {
		await seedStoredShow();
		await insertSeasons(db.client(), [
			{ id: "season-sidecar-1", stableKey: SEASON_1_KEY, metadataId: SHOW_ID, seasonNumber: 1, name: "Stored Season" },
		]);
		const enqueued: ImageProcessingData[] = [];

		const result = await importer(enqueued).checkMetadata({
			type: "tv_show",
			parsed: { type: "tv_show", title: "filename", season: 1, episode: 4 },
			sidecar: {
				identifiers: { tmdb: "777" },
				seasonPosterPath: "/media/Show/season1-poster.jpg",
				episodeName: "The Long Dark",
				episodeThumbnailPath: "/media/Show/e04-thumb.jpg",
			},
		});

		const [episode] = await selectEpisodes(db.client());
		if (!episode) throw new Error("The import must store the new episode row");
		expect(episode.title).toBe("The Long Dark");
		expect(episode.episodeNumber).toBe(4);
		expect(result).toEqual({ metadataId: "show-sidecar", movieId: null, episodeId: episode.id });
		const [season] = await selectSeasons(db.client());
		expect(season?.name).toBe("Stored Season");
		expect(enqueued.find((image) => image.kind === "season")?.urls).toBe("/media/Show/season1-poster.jpg");
		expect(enqueued.find((image) => image.kind === "episode")?.urls).toBe("/media/Show/e04-thumb.jpg");
	});

	test("creates the season and episode when the stored show has neither", async () => {
		await seedStoredShow();
		const enqueued: ImageProcessingData[] = [];

		const result = await importer(enqueued).checkMetadata({
			type: "tv_show",
			parsed: { type: "tv_show", title: "filename", season: 1, episode: 3 },
			sidecar: {
				identifiers: { tmdb: "777" },
				seasonName: "Season One",
				seasonPosterPath: "/media/Show/season01-poster.jpg",
				episodeName: "In Space, No One…",
				episodeThumbnailPath: "/media/Show/e03-thumb.jpg",
			},
		});

		expect(result).toEqual(await storedRowIds());
		const [season] = await selectSeasons(db.client());
		expect(season?.seasonNumber).toBe(1);
		expect(season?.name).toBe("Season One");
		const [episode] = await selectEpisodes(db.client());
		expect(episode?.episodeNumber).toBe(3);
		expect(episode?.title).toBe("In Space, No One…");
		expect(enqueued.find((image) => image.kind === "season")?.urls).toBe("/media/Show/season01-poster.jpg");
		expect(enqueued.find((image) => image.kind === "episode")?.urls).toBe("/media/Show/e03-thumb.jpg");
	});
});
