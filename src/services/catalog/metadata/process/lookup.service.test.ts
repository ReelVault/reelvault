import { expect, test } from "bun:test";
import { JellyfinFormatAdapter } from "@/modules/metadata-sidecars/formats/jellyfin/jellyfin-format.adapter";
import { insertMetadata, insertMetadataProviders, insertProviders } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { findMetadataByIdentifiers } from "./lookup.service";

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
