import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { clearCountCache } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";

import { insertDefaultList } from "../helpers/rows.fixture";
import { useTestDatabase } from "../helpers/test-database.helper";
import { installSessionStub, send } from "../security/security.helper";

/**
 * Route-boundary coverage for the 1.4.0 watchlist and watched-history filters.
 * Two profiles of the same account and one profile of another account own rows
 * that differ by title, library, genre, year and completion state, so every
 * filter has a row it must return and a row it must exclude.
 */
const { client } = useTestDatabase();
const sessionStub = installSessionStub();
afterAll(() => sessionStub.restore());

interface Page<T> {
	data: T[];
	total: number;
	page: number;
	limit: number;
	totalPages: number;
	nextCursor?: string;
	counts?: { movie: number; tv_show: number };
}

const NOW = new Date("2024-01-01T00:00:00Z");
const PROFILE_A = "view-profile-a";
const PROFILE_B = "view-profile-b";
const PROFILE_FOREIGN = "view-profile-foreign";

async function seedCatalog(): Promise<void> {
	await client()
		.insert(schema.users)
		.values(
			["security-user", "security-other"].map((id) => ({
				id,
				name: id,
				email: `${id}@example.test`,
				emailVerified: true,
				createdAt: NOW,
				updatedAt: NOW,
			})),
		);
	await client()
		.insert(schema.profiles)
		.values([
			{ id: PROFILE_A, userId: "security-user", name: "Viewer A", createdAt: NOW, updatedAt: NOW },
			{ id: PROFILE_B, userId: "security-user", name: "Viewer B", createdAt: NOW, updatedAt: NOW },
			{ id: PROFILE_FOREIGN, userId: "security-other", name: "Other account", createdAt: NOW, updatedAt: NOW },
		]);
	await client()
		.insert(schema.libraries)
		.values([
			{ id: "lib-alpha", name: "Alpha library", type: "movies", createdAt: NOW, updatedAt: NOW },
			{ id: "lib-beta", name: "Beta library", type: "movies", createdAt: NOW, updatedAt: NOW },
		]);
	await client()
		.insert(schema.genres)
		.values([
			{ id: "genre-action", name: "Action", stableKey: "action", createdAt: NOW, updatedAt: NOW },
			{ id: "genre-drama", name: "Drama", stableKey: "drama", createdAt: NOW, updatedAt: NOW },
		]);
	await client()
		.insert(schema.metadata)
		.values([
			{
				id: "meta-alpha",
				stableKey: "meta-alpha",
				title: "Alpha Voyage",
				type: "movie",
				releaseDate: "2021-05-10",
				createdAt: NOW,
				updatedAt: NOW,
			},
			{
				id: "meta-beta",
				stableKey: "meta-beta",
				title: "Beta Drift",
				type: "movie",
				releaseDate: "2019-03-01",
				createdAt: NOW,
				updatedAt: NOW,
			},
			{
				id: "meta-show",
				stableKey: "meta-show",
				title: "Gamma Series",
				type: "tv_show",
				releaseDate: "2022-07-01",
				createdAt: NOW,
				updatedAt: NOW,
			},
		]);
	await client()
		.insert(schema.metadataGenres)
		.values([
			{ metadataId: "meta-alpha", genreId: "genre-action" },
			{ metadataId: "meta-beta", genreId: "genre-drama" },
			{ metadataId: "meta-show", genreId: "genre-action" },
		]);
	await client()
		.insert(schema.movies)
		.values([
			{ id: "movie-alpha", stableKey: "movie-alpha", metadataId: "meta-alpha", createdAt: NOW, updatedAt: NOW },
			{ id: "movie-beta", stableKey: "movie-beta", metadataId: "meta-beta", createdAt: NOW, updatedAt: NOW },
		]);
	await client()
		.insert(schema.seasons)
		.values({ id: "season-show", stableKey: "season-show", metadataId: "meta-show", seasonNumber: 1, createdAt: NOW, updatedAt: NOW });
	await client().insert(schema.episodes).values({
		id: "episode-show",
		stableKey: "episode-show",
		seasonId: "season-show",
		episodeNumber: 1,
		createdAt: NOW,
		updatedAt: NOW,
	});
	await client()
		.insert(schema.mediaFiles)
		.values([
			{
				id: "file-alpha",
				libraryId: "lib-alpha",
				metadataId: "meta-alpha",
				movieId: "movie-alpha",
				filePath: "/alpha/movie.mkv",
				fileName: "movie.mkv",
				createdAt: NOW,
				updatedAt: NOW,
			},
			{
				id: "file-beta",
				libraryId: "lib-beta",
				metadataId: "meta-beta",
				movieId: "movie-beta",
				filePath: "/beta/movie.mkv",
				fileName: "movie.mkv",
				createdAt: NOW,
				updatedAt: NOW,
			},
			{
				id: "file-show",
				libraryId: "lib-alpha",
				metadataId: "meta-show",
				episodeId: "episode-show",
				filePath: "/gamma/s01e01.mkv",
				fileName: "s01e01.mkv",
				createdAt: NOW,
				updatedAt: NOW,
			},
		]);
}

async function seedViewing(): Promise<void> {
	await insertDefaultList(client(), [
		{ profileId: PROFILE_A, metadataId: "meta-alpha" },
		{ profileId: PROFILE_A, metadataId: "meta-beta" },
		{ profileId: PROFILE_A, metadataId: "meta-show" },
		{ profileId: PROFILE_B, metadataId: "meta-beta" },
		{ profileId: PROFILE_FOREIGN, metadataId: "meta-alpha" },
	]);
	await client()
		.insert(schema.playbackProgress)
		.values([
			{
				profileId: PROFILE_A,
				mediaFileId: "file-alpha",
				position: 3600,
				duration: 3600,
				completed: true,
				createdAt: NOW,
				updatedAt: NOW,
			},
			{
				profileId: PROFILE_A,
				mediaFileId: "file-beta",
				position: 100,
				duration: 3600,
				completed: false,
				createdAt: NOW,
				updatedAt: NOW,
			},
			{
				profileId: PROFILE_B,
				mediaFileId: "file-beta",
				position: 3600,
				duration: 3600,
				completed: true,
				createdAt: NOW,
				updatedAt: NOW,
			},
		]);
	await client()
		.insert(schema.watchedHistory)
		.values([
			{
				id: "hist-alpha",
				profileId: PROFILE_A,
				mediaFileId: "file-alpha",
				isFullWatch: true,
				watchedAt: new Date("2024-01-10T10:00:00Z"),
				createdAt: NOW,
				updatedAt: NOW,
			},
			{
				id: "hist-beta",
				profileId: PROFILE_A,
				mediaFileId: "file-beta",
				isFullWatch: false,
				watchedAt: new Date("2024-06-15T12:00:00Z"),
				createdAt: NOW,
				updatedAt: NOW,
			},
			{
				id: "hist-show",
				profileId: PROFILE_A,
				mediaFileId: "file-show",
				isFullWatch: false,
				watchedAt: new Date("2025-02-20T08:00:00Z"),
				createdAt: NOW,
				updatedAt: NOW,
			},
			{
				id: "hist-b",
				profileId: PROFILE_B,
				mediaFileId: "file-beta",
				isFullWatch: true,
				watchedAt: new Date("2024-07-01T09:00:00Z"),
				createdAt: NOW,
				updatedAt: NOW,
			},
			{
				id: "hist-foreign",
				profileId: PROFILE_FOREIGN,
				mediaFileId: "file-alpha",
				isFullWatch: true,
				watchedAt: new Date("2024-01-01T09:00:00Z"),
				createdAt: NOW,
				updatedAt: NOW,
			},
		]);
}

beforeEach(async () => {
	clearRateLimitBuckets();
	clearCountCache();
	invalidateResponseBodies();
	await seedCatalog();
	await seedViewing();
	for (const id of [PROFILE_A, PROFILE_B, PROFILE_FOREIGN]) {
		profilesRepository.invalidateCached(id);
	}
});

async function getPage<T>(path: string, profileId: string): Promise<Page<T>> {
	const response = await send("GET", path, { role: "user", headers: { "x-profile-id": profileId } });
	expect(response.status).toBe(200);

	return (await response.json()) as Page<T>;
}

function watchedIds(page: Page<{ metadataId: string }>): string[] {
	return page.data.map((row) => row.metadataId).toSorted();
}

function historyIds(page: Page<{ id: string }>): string[] {
	return page.data.map((row) => row.id).toSorted();
}

describe("GET /me/playlists/default/items filters", () => {
	test("q finds a title in the joined catalog", async () => {
		const page = await getPage<{ metadataId: string }>("/v1/me/playlists/default/items?q=Alpha", PROFILE_A);

		expect(watchedIds(page)).toEqual(["meta-alpha"]);
		expect(page.total).toBe(1);
	});

	test("type restricts entries to one catalog type", async () => {
		const page = await getPage<{ metadataId: string }>("/v1/me/playlists/default/items?type=tv_show", PROFILE_A);

		expect(watchedIds(page)).toEqual(["meta-show"]);
		expect(page.total).toBe(1);
	});

	test("counts every movie and show in the filtered list", async () => {
		const page = await getPage<{ metadataId: string }>("/v1/me/playlists/default/items", PROFILE_A);

		expect(page.counts).toEqual({ movie: 2, tv_show: 1 });
		expect(page.total).toBe(3);
	});

	test("a type filter still reports both type totals", async () => {
		const page = await getPage<{ metadataId: string }>("/v1/me/playlists/default/items?type=movie", PROFILE_A);

		expect(watchedIds(page)).toEqual(["meta-alpha", "meta-beta"]);
		expect(page.counts).toEqual({ movie: 2, tv_show: 1 });
		expect(page.total).toBe(2);
	});

	test("the watched filter narrows the type totals with the page", async () => {
		const page = await getPage<{ metadataId: string }>("/v1/me/playlists/default/items?watched=true", PROFILE_A);

		expect(watchedIds(page)).toEqual(["meta-alpha"]);
		expect(page.counts).toEqual({ movie: 1, tv_show: 0 });
	});

	test("libraryIds restricts entries to titles with a file in that library", async () => {
		const page = await getPage<{ metadataId: string }>("/v1/me/playlists/default/items?libraryIds=lib-beta", PROFILE_A);

		expect(watchedIds(page)).toEqual(["meta-beta"]);
		expect(page.total).toBe(1);
	});

	test("genreIds restricts entries by the title's genre", async () => {
		const page = await getPage<{ metadataId: string }>("/v1/me/playlists/default/items?genreIds=genre-action", PROFILE_A);

		expect(watchedIds(page)).toEqual(["meta-alpha", "meta-show"]);
		expect(page.total).toBe(2);
	});

	test("yearFrom excludes titles released before the bound", async () => {
		const page = await getPage<{ metadataId: string }>("/v1/me/playlists/default/items?yearFrom=2021", PROFILE_A);

		expect(watchedIds(page)).toEqual(["meta-alpha", "meta-show"]);
	});

	test("yearTo excludes titles released after the bound", async () => {
		const page = await getPage<{ metadataId: string }>("/v1/me/playlists/default/items?yearTo=2019", PROFILE_A);

		expect(watchedIds(page)).toEqual(["meta-beta"]);
	});

	test("watched=true keeps only titles completed by the active profile", async () => {
		const page = await getPage<{ metadataId: string }>("/v1/me/playlists/default/items?watched=true", PROFILE_A);

		expect(watchedIds(page)).toEqual(["meta-alpha"]);
	});

	test("watched=false keeps titles without completed progress", async () => {
		const page = await getPage<{ metadataId: string }>("/v1/me/playlists/default/items?watched=false", PROFILE_A);

		expect(watchedIds(page)).toEqual(["meta-beta", "meta-show"]);
	});

	test("a caller-supplied profileId cannot redirect the watched filter", async () => {
		const page = await getPage<{ metadataId: string }>(`/v1/me/playlists/default/items?watched=true&profileId=${PROFILE_B}`, PROFILE_A);

		expect(watchedIds(page)).toEqual(["meta-alpha"]);
	});

	test("fields projection keeps the unfiltered page counters", async () => {
		const page = await getPage<{ id: string; metadataId: string }>("/v1/me/playlists/default/items?fields=id,metadataId", PROFILE_A);

		expect(page.data.map((row) => Object.keys(row).toSorted())).toEqual([
			["addedAt", "id", "metadataId", "position", "status"],
			["addedAt", "id", "metadataId", "position", "status"],
			["addedAt", "id", "metadataId", "position", "status"],
		]);
		expect(page.total).toBe(3);
	});

	test("hydrate embeds catalog cards for the filtered page", async () => {
		const page = await getPage<{ metadataId: string; metadata: { title: string } }>(
			"/v1/me/playlists/default/items?genreIds=genre-action&include=metadata",
			PROFILE_A,
		);

		expect(page.data.map((row) => [row.metadataId, row.metadata.title] as const).toSorted((a, b) => a[0].localeCompare(b[0]))).toEqual([
			["meta-alpha", "Alpha Voyage"],
			["meta-show", "Gamma Series"],
		]);
		expect(page.counts).toEqual({ movie: 1, tv_show: 1 });
		expect(page.total).toBe(2);
	});

	test("another profile never sees the first profile's rows even with a query filter", async () => {
		const filtered = await getPage<{ metadataId: string }>(`/v1/me/playlists/default/items?q=Alpha&profileId=${PROFILE_A}`, PROFILE_B);
		const own = await getPage<{ metadataId: string }>("/v1/me/playlists/default/items", PROFILE_B);

		expect(filtered.data).toEqual([]);
		expect(filtered.total).toBe(0);
		expect(watchedIds(own)).toEqual(["meta-beta"]);
	});
});

describe("GET /me/watched-history filters", () => {
	test("q matches the played title", async () => {
		const page = await getPage<{ id: string }>("/v1/me/watched-history?q=Alpha", PROFILE_A);

		expect(historyIds(page)).toEqual(["hist-alpha"]);
		expect(page.total).toBe(1);
	});

	test("metadataId matches plays of one title", async () => {
		const page = await getPage<{ id: string }>("/v1/me/watched-history?metadataId=meta-beta", PROFILE_A);

		expect(historyIds(page)).toEqual(["hist-beta"]);
	});

	test("libraryId matches plays from one library", async () => {
		const page = await getPage<{ id: string }>("/v1/me/watched-history?libraryId=lib-beta", PROFILE_A);

		expect(historyIds(page)).toEqual(["hist-beta"]);
	});

	test("type matches plays of one catalog type", async () => {
		const page = await getPage<{ id: string }>("/v1/me/watched-history?type=tv_show", PROFILE_A);

		expect(historyIds(page)).toEqual(["hist-show"]);
	});

	test("completed=true keeps full watches", async () => {
		const page = await getPage<{ id: string }>("/v1/me/watched-history?completed=true", PROFILE_A);

		expect(historyIds(page)).toEqual(["hist-alpha"]);
	});

	test("completed=false keeps partial watches", async () => {
		const page = await getPage<{ id: string }>("/v1/me/watched-history?completed=false", PROFILE_A);

		expect(historyIds(page)).toEqual(["hist-beta", "hist-show"]);
	});

	test("watchedAtFrom excludes plays before the bound", async () => {
		const page = await getPage<{ id: string }>("/v1/me/watched-history?watchedAtFrom=2024-06-01T00:00:00Z", PROFILE_A);

		expect(historyIds(page)).toEqual(["hist-beta", "hist-show"]);
	});

	test("watchedAtTo excludes plays after the bound", async () => {
		const page = await getPage<{ id: string }>("/v1/me/watched-history?watchedAtTo=2024-02-01T00:00:00Z", PROFILE_A);

		expect(historyIds(page)).toEqual(["hist-alpha"]);
	});

	test("fields projection omits unrelated properties but keeps the total", async () => {
		const page = await getPage<{ id: string; watchedAt: string }>("/v1/me/watched-history?fields=id,watchedAt", PROFILE_A);

		expect(page.data.map((row) => Object.keys(row).toSorted())).toEqual([
			["id", "watchedAt"],
			["id", "watchedAt"],
			["id", "watchedAt"],
		]);
		expect(page.total).toBe(3);
	});

	test("a cursor walks the filtered pages without losing or repeating rows", async () => {
		const first = await getPage<{ id: string }>("/v1/me/watched-history?completed=false&limit=1", PROFILE_A);

		expect(historyIds(first)).toEqual(["hist-show"]);
		expect(first.total).toBe(2);

		const second = await getPage<{ id: string }>(
			`/v1/me/watched-history?completed=false&limit=1&cursor=${encodeURIComponent(first.nextCursor ?? "")}`,
			PROFILE_A,
		);

		expect(historyIds(second)).toEqual(["hist-beta"]);
		expect(second.total).toBe(2);
		expect(second.nextCursor).toBeUndefined();
	});

	test("another profile never sees the first profile's history even with a query filter", async () => {
		const filtered = await getPage<{ id: string }>(`/v1/me/watched-history?q=Alpha&profileId=${PROFILE_A}`, PROFILE_B);
		const own = await getPage<{ id: string }>("/v1/me/watched-history?completed=true", PROFILE_B);

		expect(filtered.data).toEqual([]);
		expect(filtered.total).toBe(0);
		expect(historyIds(own)).toEqual(["hist-b"]);
	});
});
