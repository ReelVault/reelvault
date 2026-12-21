import { expect, test } from "bun:test";

import { JellyfinFormatAdapter } from "@/modules/metadata-sidecars/formats/jellyfin/jellyfin-format.adapter";
import { createInFlightCache } from "@/utils/cache/memory.cache";
import { createLogger } from "@/utils/logging/logger.utils";

import {
	insertEpisodes,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertMetadataProviders,
	insertMovies,
	insertProviders,
	insertSeasons,
} from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import type { CreatedProviderMetadata } from "../providers/metadata-create.utils";
import { findMetadataByIdentifiers, resolveLocalTVShow } from "./lookup.service";
import type { MetadataProcessState } from "./metadata-process.types";

const db = useTestDatabase();

/** Seeds one provider row, its metadata title and the link between them; returns the provider id. */
async function seedLinkedMetadata(input: {
	providerName: string;
	entityType: "movie" | "tv_show";
	externalId: string;
	metadataId: string;
	stableKey: string;
	title: string;
	releaseDate: string;
}): Promise<string> {
	const [provider] = await insertProviders(db.client(), {
		stableKey: `${input.providerName}:${input.externalId}`,
		name: input.providerName,
		entityType: input.entityType,
		externalId: input.externalId,
	});
	if (!provider) throw new Error("The provider fixture must insert a row");
	await insertMetadata(db.client(), {
		id: input.metadataId,
		stableKey: input.stableKey,
		title: input.title,
		type: input.entityType,
		releaseDate: input.releaseDate,
	});
	await insertMetadataProviders(db.client(), { metadataId: input.metadataId, providerId: provider.id });

	return provider.id;
}

async function seedImdbMovie(): Promise<void> {
	await seedLinkedMetadata({
		providerName: "imdb",
		entityType: "movie",
		externalId: "tt0110912",
		metadataId: "metadata-imdb",
		stableKey: "movie:imdb",
		title: "IMDB title",
		releaseDate: "1994-09-23",
	});
}

async function seedAnilistMovie(): Promise<void> {
	await seedLinkedMetadata({
		providerName: "anilist",
		entityType: "movie",
		externalId: "16498",
		metadataId: "metadata-anilist",
		stableKey: "movie:anilist",
		title: "AniList title",
		releaseDate: "2013-04-07",
	});
}

async function seedDupProviders(): Promise<void> {
	await seedLinkedMetadata({
		providerName: "tmdb",
		entityType: "movie",
		externalId: "123",
		metadataId: "metadata-dup-tmdb",
		stableKey: "movie:dup-tmdb",
		title: "Dup TMDB title",
		releaseDate: "2002-02-02",
	});
	await seedLinkedMetadata({
		providerName: "imdb",
		entityType: "movie",
		externalId: "123",
		metadataId: "metadata-dup-imdb",
		stableKey: "movie:dup-imdb",
		title: "Dup IMDB title",
		releaseDate: "2003-03-03",
	});
	await seedLinkedMetadata({
		providerName: "anilist",
		entityType: "movie",
		externalId: "123",
		metadataId: "metadata-dup-anilist",
		stableKey: "movie:dup-anilist",
		title: "Dup AniList title",
		releaseDate: "2004-04-04",
	});
}

test("resolves a metadata row through a plugin provider's NFO identifier", async () => {
	const [provider] = await insertProviders(db.client(), {
		stableKey: "anilist:16498",
		name: "anilist",
		entityType: "movie",
		externalId: "16498",
	});
	if (!provider) throw new Error("The provider fixture must insert a row");
	await insertMetadata(db.client(), {
		id: "metadata-1",
		stableKey: "movie:attack-on-titan:2013-04-07",
		title: "Attack on Titan",
		type: "movie",
		releaseDate: "2013-04-07",
	});
	await insertMetadataProviders(db.client(), { metadataId: "metadata-1", providerId: provider.id });

	const found = await findMetadataByIdentifiers("movie", { identifiers: { anilist: "16498" } });

	expect(found).toMatchObject({
		metadataId: "metadata-1",
		providers: [{ providerId: "anilist", externalId: "16498" }],
	});
});

test("keeps tmdb ahead of a plugin identifier when both are present", async () => {
	const [tmdb] = await insertProviders(db.client(), {
		stableKey: "tmdb:1399",
		name: "tmdb",
		entityType: "movie",
		externalId: "1399",
	});
	const [anilist] = await insertProviders(db.client(), {
		stableKey: "anilist:16498",
		name: "anilist",
		entityType: "movie",
		externalId: "16498",
	});
	if (!(tmdb && anilist)) throw new Error("The provider fixture must insert rows");
	await insertMetadata(db.client(), [
		{ id: "metadata-tmdb", stableKey: "movie:tmdb", title: "TMDB title", type: "movie", releaseDate: "2011-04-17" },
		{ id: "metadata-anilist", stableKey: "movie:anilist", title: "AniList title", type: "movie", releaseDate: "2013-04-07" },
	]);
	await insertMetadataProviders(db.client(), [
		{ metadataId: "metadata-tmdb", providerId: tmdb.id },
		{ metadataId: "metadata-anilist", providerId: anilist.id },
	]);

	const found = await findMetadataByIdentifiers("movie", { identifiers: { anilist: "16498", tmdb: "1399" } });

	expect(found?.metadataId).toBe("metadata-tmdb");
});

test("matches a plugin provider from a typed NFO uniqueid", async () => {
	const [provider] = await insertProviders(db.client(), {
		stableKey: "anilist:16498",
		name: "anilist",
		entityType: "movie",
		externalId: "16498",
	});
	if (!provider) throw new Error("The provider fixture must insert a row");
	await insertMetadata(db.client(), {
		id: "metadata-nfo",
		stableKey: "movie:nfo:2013-04-07",
		title: "Attack on Titan",
		type: "movie",
		releaseDate: "2013-04-07",
	});
	await insertMetadataProviders(db.client(), { metadataId: "metadata-nfo", providerId: provider.id });
	const document = await new JellyfinFormatAdapter().read({
		documentPath: "/media/Attack on Titan/movie.nfo",
		content: '<movie><title>Attack on Titan</title><uniqueid type="anilist">16498</uniqueid></movie>',
	});
	if (!document) throw new Error("The NFO fixture must read");

	const found = await findMetadataByIdentifiers("movie", { identifiers: document.identifiers });

	expect(found?.metadataId).toBe("metadata-nfo");
});

test("returns undefined when no sidecar identifier matches a catalog title", async () => {
	await seedLinkedMetadata({
		providerName: "tmdb",
		entityType: "movie",
		externalId: "1399",
		metadataId: "metadata-tmdb",
		stableKey: "movie:tmdb",
		title: "TMDB title",
		releaseDate: "2011-04-17",
	});

	const found = await findMetadataByIdentifiers("movie", { identifiers: { tmdb: "9999", imdb: "tt0000000" } });

	expect(found).toBeUndefined();
});

test("keeps imdb ahead of a plugin identifier when tmdb misses", async () => {
	await seedImdbMovie();
	await seedAnilistMovie();

	const found = await findMetadataByIdentifiers("movie", { identifiers: { tmdb: "9999", anilist: "16498", imdb: "tt0110912" } });

	expect(found).toEqual({
		metadataId: "metadata-imdb",
		stableKey: "movie:imdb",
		metadata: { externalId: "tt0110912", title: "IMDB title", releaseDate: "1994-09-23" },
		providers: [{ providerId: "imdb", externalId: "tt0110912" }],
	});
});

test("keeps plugin identifiers in alphabetical order when no core identifier matches", async () => {
	await seedLinkedMetadata({
		providerName: "zebra",
		entityType: "movie",
		externalId: "777",
		metadataId: "metadata-zebra",
		stableKey: "movie:zebra",
		title: "Zebra title",
		releaseDate: "2001-01-01",
	});
	await seedAnilistMovie();

	const found = await findMetadataByIdentifiers("movie", { identifiers: { zebra: "777", anilist: "16498" } });

	expect(found).toEqual({
		metadataId: "metadata-anilist",
		stableKey: "movie:anilist",
		metadata: { externalId: "16498", title: "AniList title", releaseDate: "2013-04-07" },
		providers: [{ providerId: "anilist", externalId: "16498" }],
	});
});

test("keeps tmdb ahead when the same external id exists under several providers", async () => {
	await seedDupProviders();

	const found = await findMetadataByIdentifiers("movie", { identifiers: { anilist: "123", imdb: "123", tmdb: "123" } });

	expect(found).toEqual({
		metadataId: "metadata-dup-tmdb",
		stableKey: "movie:dup-tmdb",
		metadata: { externalId: "123", title: "Dup TMDB title", releaseDate: "2002-02-02" },
		providers: [{ providerId: "tmdb", externalId: "123" }],
	});
});

test("keeps imdb ahead of a plugin provider for the same external id", async () => {
	await seedDupProviders();

	const found = await findMetadataByIdentifiers("movie", { identifiers: { anilist: "123", imdb: "123" } });

	expect(found).toEqual({
		metadataId: "metadata-dup-imdb",
		stableKey: "movie:dup-imdb",
		metadata: { externalId: "123", title: "Dup IMDB title", releaseDate: "2003-03-03" },
		providers: [{ providerId: "imdb", externalId: "123" }],
	});
});

test("returns undefined when only the crossed provider pairs exist", async () => {
	await seedLinkedMetadata({
		providerName: "tmdb",
		entityType: "movie",
		externalId: "5555",
		metadataId: "metadata-cross-tmdb",
		stableKey: "movie:cross-tmdb",
		title: "Cross TMDB title",
		releaseDate: "2005-05-05",
	});
	await seedLinkedMetadata({
		providerName: "anilist",
		entityType: "movie",
		externalId: "6666",
		metadataId: "metadata-cross-anilist",
		stableKey: "movie:cross-anilist",
		title: "Cross AniList title",
		releaseDate: "2006-06-06",
	});

	const found = await findMetadataByIdentifiers("movie", { identifiers: { tmdb: "6666", anilist: "5555" } });

	expect(found).toBeUndefined();
});

test("returns undefined when the sidecar carries no identifiers", async () => {
	const found = await findMetadataByIdentifiers("movie", { identifiers: {} });

	expect(found).toBeUndefined();
});

test("skips an empty tmdb identifier and resolves through imdb", async () => {
	await seedImdbMovie();

	const found = await findMetadataByIdentifiers("movie", { identifiers: { tmdb: "", imdb: "tt0110912" } });

	expect(found).toEqual({
		metadataId: "metadata-imdb",
		stableKey: "movie:imdb",
		metadata: { externalId: "tt0110912", title: "IMDB title", releaseDate: "1994-09-23" },
		providers: [{ providerId: "imdb", externalId: "tt0110912" }],
	});
});

test("returns undefined when a tv_show provider is queried as a movie", async () => {
	await seedLinkedMetadata({
		providerName: "imdb",
		entityType: "tv_show",
		externalId: "tt999",
		metadataId: "metadata-tv-imdb",
		stableKey: "tv:imdb",
		title: "TV IMDB title",
		releaseDate: "2020-01-01",
	});

	const found = await findMetadataByIdentifiers("movie", { identifiers: { imdb: "tt999" } });

	expect(found).toBeUndefined();
});

test("picks the smaller metadata id when one provider links two metadata rows", async () => {
	const providerId = await seedLinkedMetadata({
		providerName: "tmdb",
		entityType: "movie",
		externalId: "9999",
		metadataId: "metadata-zz",
		stableKey: "movie:zz",
		title: "ZZ title",
		releaseDate: "2011-01-01",
	});
	await insertMetadata(db.client(), {
		id: "metadata-aa",
		stableKey: "movie:aa",
		title: "AA title",
		type: "movie",
		releaseDate: "2011-02-02",
	});
	await insertMetadataProviders(db.client(), { metadataId: "metadata-aa", providerId });

	const found = await findMetadataByIdentifiers("movie", { identifiers: { tmdb: "9999" } });

	expect(found).toEqual({
		metadataId: "metadata-aa",
		stableKey: "movie:aa",
		metadata: { externalId: "9999", title: "AA title", releaseDate: "2011-02-02" },
		providers: [{ providerId: "tmdb", externalId: "9999" }],
	});
});

test("resolves the same metadata row when the title has media files", async () => {
	await seedLinkedMetadata({
		providerName: "tmdb",
		entityType: "movie",
		externalId: "1399",
		metadataId: "metadata-big",
		stableKey: "movie:big",
		title: "Big title",
		releaseDate: "2011-04-17",
	});
	const [library] = await insertLibraries(db.client(), { name: "Movies", type: "movies" });
	const [movie] = await insertMovies(db.client(), { stableKey: "movie-big", metadataId: "metadata-big" });
	if (!(library && movie)) throw new Error("The library and movie fixtures must insert rows");
	await insertMediaFiles(db.client(), [
		{ libraryId: library.id, metadataId: "metadata-big", movieId: movie.id, filePath: "/big/one.mkv", fileName: "one.mkv" },
		{ libraryId: library.id, metadataId: "metadata-big", movieId: movie.id, filePath: "/big/two.mkv", fileName: "two.mkv" },
		{ libraryId: library.id, metadataId: "metadata-big", movieId: movie.id, filePath: "/big/three.mkv", fileName: "three.mkv" },
	]);

	const found = await findMetadataByIdentifiers("movie", { identifiers: { tmdb: "1399" } });

	expect(found).toEqual({
		metadataId: "metadata-big",
		stableKey: "movie:big",
		metadata: { externalId: "1399", title: "Big title", releaseDate: "2011-04-17" },
		providers: [{ providerId: "tmdb", externalId: "1399" }],
	});
});

/** The hit path reads no queue and no cache; the state is the shape the process functions share. */
function processState(): MetadataProcessState {
	return {
		logger: createLogger("lookup-test"),
		enqueueImages: () => Promise.resolve(),
		enqueueManyImages: () => Promise.resolve(),
		baseMetadataProcesses: createInFlightCache<CreatedProviderMetadata>(),
		imageEnqueueProcesses: createInFlightCache<void>(),
	};
}

/** A local show with episode 1 in seasons 1 and 2. */
async function seedLocalShow(): Promise<void> {
	await insertMetadata(db.client(), {
		id: "show-local",
		stableKey: "show-local",
		title: "Local Show",
		type: "tv_show",
		releaseDate: "2020-01-01",
	});
	await insertSeasons(db.client(), [
		{ id: "season-local-1", stableKey: "season-local-1", metadataId: "show-local", seasonNumber: 1 },
		{ id: "season-local-2", stableKey: "season-local-2", metadataId: "show-local", seasonNumber: 2 },
	]);
	await insertEpisodes(db.client(), [
		{ id: "episode-local-s1e1", stableKey: "episode-local-s1e1", seasonId: "season-local-1", episodeNumber: 1, title: "Pilot" },
		{ id: "episode-local-s2e1", stableKey: "episode-local-s2e1", seasonId: "season-local-2", episodeNumber: 1, title: "Return" },
	]);
}

test("resolves a season 1 episode already in the local catalog", async () => {
	await seedLocalShow();

	const result = await resolveLocalTVShow(processState(), {
		existing: { id: "show-local", title: "Local Show", releaseDate: "2020-01-01" },
		parsed: { title: "Local Show", type: "tv_show", season: 1, episode: 1 },
	});

	expect(result).toEqual({ metadataId: "show-local", movieId: null, episodeId: "episode-local-s1e1" });
});

test("resolves the season 2 episode rather than the season 1 episode with the same number", async () => {
	await seedLocalShow();

	const result = await resolveLocalTVShow(processState(), {
		existing: { id: "show-local", title: "Local Show", releaseDate: "2020-01-01" },
		parsed: { title: "Local Show", type: "tv_show", season: 2, episode: 1 },
	});

	expect(result).toEqual({ metadataId: "show-local", movieId: null, episodeId: "episode-local-s2e1" });
});

test("returns undefined when the local show has no episode with that number", async () => {
	await seedLocalShow();

	const result = await resolveLocalTVShow(processState(), {
		existing: { id: "show-local", title: "Local Show", releaseDate: "2020-01-01" },
		parsed: { title: "Local Show", type: "tv_show", season: 1, episode: 99 },
	});

	expect(result).toBeUndefined();
});
