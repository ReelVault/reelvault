import { beforeEach, describe, expect, test } from "bun:test";

import type { MetadataFilters } from "@reelvault/sdk/common";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { clearCountCache } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";

import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { getAll } from "./catalog-reads.reader";

const db = useTestDatabase();

beforeEach(() => {
	clearCountCache();
});

async function seedProfilesAndHistory(): Promise<void> {
	const client = db.client();
	await client.insert(schema.metadata).values([
		{
			id: "m-1990",
			stableKey: "m-1990",
			title: "Alpha",
			type: "movie",
			releaseDate: "1990-01-01",
			latestMediaCreatedAt: new Date(1_000_000),
		},
		{
			id: "m-1999",
			stableKey: "m-1999",
			title: "Beta",
			type: "movie",
			releaseDate: "1999-01-01",
			latestMediaCreatedAt: new Date(2_000_000),
		},
		{
			id: "m-2020",
			stableKey: "m-2020",
			title: "Gamma",
			type: "movie",
			releaseDate: "2020-01-01",
			latestMediaCreatedAt: new Date(3_000_000),
		},
	]);
	await client.insert(schema.libraries).values({ id: "lib-1", name: "Library", type: "movies" });
	await client.insert(schema.movies).values([
		{ id: "movie-1", stableKey: "movie-1", metadataId: "m-1990" },
		{ id: "movie-2", stableKey: "movie-2", metadataId: "m-1999" },
		{ id: "movie-3", stableKey: "movie-3", metadataId: "m-2020" },
	]);
	await client.insert(schema.mediaFiles).values([
		{ id: "f-1", libraryId: "lib-1", metadataId: "m-1990", movieId: "movie-1", fileName: "1.mkv", filePath: "/1.mkv" },
		{ id: "f-2", libraryId: "lib-1", metadataId: "m-1999", movieId: "movie-2", fileName: "2.mkv", filePath: "/2.mkv" },
		{ id: "f-3", libraryId: "lib-1", metadataId: "m-2020", movieId: "movie-3", fileName: "3.mkv", filePath: "/3.mkv" },
	]);
	await client.insert(schema.users).values([
		{ id: "user-1", name: "One", email: "one@example.test", emailVerified: true },
		{ id: "user-2", name: "Two", email: "two@example.test", emailVerified: true },
	]);
	await client.insert(schema.profiles).values([
		{ id: "p1", userId: "user-1", name: "Viewer One" },
		{ id: "p2", userId: "user-2", name: "Viewer Two" },
	]);
	await client.insert(schema.playlists).values([
		{ id: "list-p1", profileId: "p1", kind: "watchlist", name: null, description: null, autoRemoveWatched: true },
		{ id: "list-p2", profileId: "p2", kind: "watchlist", name: null, description: null, autoRemoveWatched: true },
	]);
	await client.insert(schema.playlistItems).values([
		{ id: "i1", playlistId: "list-p1", metadataId: "m-1990", position: 0 },
		{ id: "i2", playlistId: "list-p2", metadataId: "m-1999", position: 0 },
	]);
	await client.insert(schema.watchedHistory).values([
		{ id: "h1", profileId: "p1", mediaFileId: "f-1", watchedAt: new Date(5_000_000), isFullWatch: true },
		{ id: "h2", profileId: "p2", mediaFileId: "f-2", watchedAt: new Date(6_000_000), isFullWatch: true },
	]);
	await client.insert(schema.playbackProgress).values([
		{ profileId: "p1", mediaFileId: "f-1", position: 100, duration: 100, completed: true },
		{ profileId: "p1", mediaFileId: "f-2", position: 30, duration: 100, completed: false },
		{ profileId: "p2", mediaFileId: "f-2", position: 100, duration: 100, completed: true },
	]);
}

/** Video and stream rows for the three files seeded above. */
async function seedStreams(): Promise<void> {
	const client = db.client();
	await client.insert(schema.mediaFileVideoStreams).values([
		{ mediaFileId: "f-1", index: 0, codecName: "h264", width: 1920, height: 1080 },
		{ mediaFileId: "f-2", index: 0, codecName: "h264", width: 1280, height: 720 },
		{ mediaFileId: "f-3", index: 0, codecName: "h264", width: 640, height: 360 },
	]);
	await client.insert(schema.mediaFileAudioStreams).values([
		{ mediaFileId: "f-1", index: 0, codecName: "aac", channels: 2, language: "EN" },
		{ mediaFileId: "f-2", index: 0, codecName: "aac", channels: 2, language: "de" },
		{ mediaFileId: "f-3", index: 0, codecName: "aac", channels: 2, language: "en" },
	]);
	await client.insert(schema.subtitles).values([
		{ mediaFileId: "f-1", language: "PL", format: "srt", type: "external", filePath: "/1.pl.srt" },
		{ mediaFileId: "f-2", language: "en", format: "srt", type: "external", filePath: "/2.en.srt" },
		{ mediaFileId: "f-3", language: "de", format: "srt", type: "external", filePath: "/3.de.srt" },
	]);
}

describe("getAll profile-scoped catalog filters", () => {
	test("inDefaultList uses the viewer profile even when the query names another one", async () => {
		await seedProfilesAndHistory();
		const spoofed: MetadataFilters & { profileId?: string } = { inDefaultList: true, profileId: "p2" };

		const page = await getAll({ ...spoofed, limit: 10 }, "p1");

		expect(page.data.map((row) => row.id)).toEqual(["m-1990"]);
	});

	test("refuses profile-scoped filters when no profile is selected", async () => {
		await seedProfilesAndHistory();
		const queries = [
			{ watchedStatus: "watched" },
			{ userRating: "liked" },
			{ inDefaultList: true },
			{ lastWatchedFrom: "1970-01-01T00:00:00.000Z" },
			{ lastWatchedTo: "2000-01-01T00:00:00.000Z" },
		] as const;

		for (const query of queries) {
			await expect(getAll({ ...query, limit: 10 })).rejects.toMatchObject({
				category: "validation",
				code: "catalog.profile_required",
			});
		}
	});

	test("unwatchedFirst keeps watched titles but orders the viewer's unwatched ones first", async () => {
		await seedProfilesAndHistory();

		const first = await getAll({ limit: 10, unwatchedFirst: true }, "p1");
		const second = await getAll({ limit: 10, unwatchedFirst: true }, "p2");

		expect(first.data.map((row) => row.id)).toEqual(["m-2020", "m-1990", "m-1999"]);
		expect(second.data.map((row) => row.id)).toEqual(["m-1990", "m-2020", "m-1999"]);
	});

	test("keeps unscoped filters usable without a profile", async () => {
		await seedProfilesAndHistory();

		const page = await getAll({ limit: 10, type: "movie" });

		expect(page.data.map((row) => row.id).toSorted()).toEqual(["m-1990", "m-1999", "m-2020"]);
	});

	test("lastWatchedFrom uses the viewer profile's history", async () => {
		await seedProfilesAndHistory();
		const query = { limit: 10, lastWatchedFrom: "1970-01-01T01:00:00.000Z" };

		const first = await getAll(query, "p1");
		const second = await getAll(query, "p2");

		expect(first.data.map((row) => row.id)).toEqual(["m-1990"]);
		expect(second.data.map((row) => row.id)).toEqual(["m-1999"]);
	});
});

describe("getAll stream filters", () => {
	test("resolution narrows titles without a profile", async () => {
		await seedProfilesAndHistory();
		await seedStreams();

		const page = await getAll({ limit: 10, resolution: "1080p" });

		expect(page.data.map((row) => row.id)).toEqual(["m-1990"]);
	});

	test("stream language filters narrow titles without a profile", async () => {
		await seedProfilesAndHistory();
		await seedStreams();

		const audio = await getAll({ limit: 10, audioLanguage: "en" });
		const subtitles = await getAll({ limit: 10, subtitleLanguage: "PL" });

		expect(audio.data.map((row) => row.id)).toEqual(["m-1990", "m-2020"]);
		expect(subtitles.data.map((row) => row.id)).toEqual(["m-1990"]);
	});

	test("stream filters stay independent of the viewer's watch state", async () => {
		await seedProfilesAndHistory();
		await seedStreams();
		const query: MetadataFilters & { limit: number } = { limit: 10, resolution: "1080p", audioLanguage: "EN", subtitleLanguage: "pl" };

		const unscoped = await getAll(query);
		const first = await getAll({ ...query, watchedStatus: "watched" }, "p1");
		const second = await getAll({ ...query, watchedStatus: "watched" }, "p2");

		expect(unscoped.data.map((row) => row.id)).toEqual(["m-1990"]);
		expect(first.data.map((row) => row.id)).toEqual(["m-1990"]);
		expect(second.data.map((row) => row.id)).toEqual([]);
	});
});
