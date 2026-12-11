import { expect, test } from "bun:test";
import { JellyfinFormatAdapter } from "@/modules/metadata-sidecars/formats/jellyfin/jellyfin-format.adapter";
import { createInFlightCache } from "@/utils/cache/memory.cache";
import { createLogger } from "@/utils/logging/logger.utils";
import {
	insertEpisodes,
	insertMetadata,
	insertMetadataProviders,
	insertProviders,
	insertSeasons,
} from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import type { CreatedProviderMetadata } from "../providers/metadata-create.utils";
import { findMetadataByIdentifiers, resolveLocalTVShow } from "./lookup.service";
import type { MetadataProcessState } from "./metadata-process.types";

const db = useTestDatabase();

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

/** The hit path reads no queue and no cache; the state is the shape the process functions share. */
function processState(): MetadataProcessState {
	return {
		logger: createLogger("lookup-test"),
		enqueueImages: () => Promise.resolve(),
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
