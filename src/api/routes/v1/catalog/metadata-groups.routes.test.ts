import { afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { clearCountCache } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";
import { backfillFolderPath } from "@/repositories/catalog/metadata/folder-path.writer";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import {
	insertGenres,
	insertLibraries,
	insertLibraryPaths,
	insertMediaFiles,
	insertMetadata,
	insertProfiles,
	insertUsers,
} from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { metadataRoutes } from "./metadata.routes";

const app = new Elysia({ prefix: "/v1" }).use(metadataRoutes);
const { client } = useTestDatabase();

interface ListBody {
	data: Array<{ id: string }>;
	groups?: Array<{ key: string; label: string; count: number }>;
	total: number;
	code?: string;
}

const TITLES = [
	{ id: "m-90", title: "Zeta", date: "1994-05-01", library: "lib-a", path: "/alpha/zeta.mkv", genre: "g-action" },
	{ id: "m-99", title: "Alpha", date: "1999-05-01", library: "lib-b", path: "/beta/alpha.mkv", genre: "g-drama" },
	{ id: "m-00", title: "Omega", date: "2001-05-01", library: "lib-a", path: "/alpha/omega.mkv", genre: "g-action" },
	{ id: "m-08", title: "Beta", date: "2008-05-01", library: "lib-b", path: "/beta/beta.mkv", genre: "g-drama" },
	{ id: "m-20", title: "Gamma", date: "2020-05-01", library: "lib-b", path: "/beta/gamma.mkv", genre: "" },
] as const;

async function seedCatalog(): Promise<void> {
	await insertUsers(client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Ann" });
	await insertLibraries(client(), [
		{ id: "lib-a", name: "A", type: "movies" },
		{ id: "lib-b", name: "B", type: "movies" },
	]);
	await insertLibraryPaths(client(), [
		{ id: "lp-a", libraryId: "lib-a", stableKey: "lp-a", path: "/alpha" },
		{ id: "lp-b", libraryId: "lib-b", stableKey: "lp-b", path: "/beta" },
	]);
	await insertGenres(client(), [
		{ id: "g-action", stableKey: "action", name: "Action" },
		{ id: "g-drama", stableKey: "drama", name: "Drama" },
	]);
	await insertMetadata(
		client(),
		TITLES.map((title) => ({
			id: title.id,
			stableKey: title.id,
			title: title.title,
			type: "movie" as const,
			releaseDate: title.date,
			latestMediaCreatedAt: new Date("2024-01-01T00:00:00.000Z"),
		})),
	);
	await client()
		.insert(schema.movies)
		.values(TITLES.map((title) => ({ id: `movie-${title.id}`, stableKey: `movie-${title.id}`, metadataId: title.id })));
	await insertMediaFiles(
		client(),
		TITLES.map((title) => ({
			id: `f-${title.id}`,
			libraryId: title.library,
			metadataId: title.id,
			movieId: `movie-${title.id}`,
			filePath: title.path,
			fileName: title.path.split("/").at(-1) ?? "file.mkv",
		})),
	);
	await client()
		.insert(schema.metadataGenres)
		.values(TITLES.flatMap((title) => (title.genre ? [{ metadataId: title.id, genreId: title.genre }] : [])));
	// The folder column is a denormalized value the writers maintain; raw fixture
	// inserts bypass them, so run the same idempotent fill a boot runs.
	await backfillFolderPath();
}

async function get(path: string): Promise<{ status: number; body: ListBody }> {
	const response = await app.handle(
		new Request(`http://localhost/v1/metadata${path}`, {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	return { status: response.status, body: (await response.json()) as ListBody };
}

const stubs: Array<{ restore(): void }> = [];

beforeEach(async () => {
	clearRateLimitBuckets();
	clearCountCache();
	stubs.push(stubSignedInSession("user-1"));
	await seedCatalog();
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	clearRateLimitBuckets();
	clearCountCache();
});

test("groupBy=decade returns whole-result counts and orders the page by decade", async () => {
	const { status, body } = await get("?groupBy=decade&limit=10");

	expect(status).toBe(200);
	expect(body.groups).toEqual([
		{ key: "1990", label: "1990s", count: 2 },
		{ key: "2000", label: "2000s", count: 2 },
		{ key: "2020", label: "2020s", count: 1 },
	]);
	expect(body.data.map((row) => row.id)).toEqual(["m-99", "m-90", "m-08", "m-00", "m-20"]);
});

test("groupBy=genre assigns each title to one group", async () => {
	const { body } = await get("?groupBy=genre&limit=10");

	expect(body.groups).toEqual([
		{ key: "g-action", label: "Action", count: 2 },
		{ key: "g-drama", label: "Drama", count: 2 },
		{ key: "unknown", label: "Unknown", count: 1 },
	]);
	expect(body.data.map((row) => row.id)).toEqual(["m-00", "m-90", "m-99", "m-08", "m-20"]);
});

test("groupBy=genre places multi-genre titles in their smallest genre group, genreless titles last", async () => {
	const extra = [
		{ id: "m-multi", title: "Middle", date: "2021-05-01" },
		{ id: "m-early", title: "Aaa First", date: "2021-06-01" },
		{ id: "m-tie-a", title: "Same Title", date: "2021-07-01" },
		{ id: "m-tie-b", title: "Same Title", date: "2021-08-01" },
	] as const;
	await insertLibraries(client(), [{ id: "lib-empty", name: "Empty", type: "movies" }]);
	await insertLibraryPaths(client(), [{ id: "lp-empty", libraryId: "lib-empty", stableKey: "lp-empty", path: "/empty" }]);
	await insertMetadata(
		client(),
		extra.map((title) => ({
			id: title.id,
			stableKey: title.id,
			title: title.title,
			type: "movie" as const,
			releaseDate: title.date,
			latestMediaCreatedAt: new Date("2024-01-01T00:00:00.000Z"),
		})),
	);
	await client()
		.insert(schema.movies)
		.values(extra.map((title) => ({ id: `movie-${title.id}`, stableKey: `movie-${title.id}`, metadataId: title.id })));
	await insertMediaFiles(
		client(),
		extra.map((title) => ({
			id: `f-${title.id}`,
			libraryId: "lib-a",
			metadataId: title.id,
			movieId: `movie-${title.id}`,
			filePath: `/alpha/${title.id}.mkv`,
			fileName: `${title.id}.mkv`,
		})),
	);
	await client()
		.insert(schema.metadataGenres)
		.values([
			{ metadataId: "m-multi", genreId: "g-drama" },
			{ metadataId: "m-multi", genreId: "g-action" },
			{ metadataId: "m-tie-a", genreId: "g-drama" },
			{ metadataId: "m-tie-b", genreId: "g-drama" },
		]);

	const { status, body } = await get("?groupBy=genre&limit=20");

	expect(status).toBe(200);
	// The empty library (path, no files) contributes no titles.
	expect(body.total).toBe(9);
	expect(body.groups).toEqual([
		{ key: "g-action", label: "Action", count: 3 },
		{ key: "g-drama", label: "Drama", count: 4 },
		{ key: "unknown", label: "Unknown", count: 2 },
	]);
	// m-multi belongs to g-action (its smallest genre id) ahead of Omega by title;
	// the Same Title pair ties on title and breaks by id; genreless titles
	// stay last even though "Aaa First" sorts first by title.
	expect(body.data.map((row) => row.id)).toEqual(["m-multi", "m-00", "m-90", "m-99", "m-08", "m-tie-a", "m-tie-b", "m-early", "m-20"]);
});

test("group counts stay whole-result while paging runs inside groups", async () => {
	const expectedGroups = [
		{ key: "1990", label: "1990s", count: 2 },
		{ key: "2000", label: "2000s", count: 2 },
		{ key: "2020", label: "2020s", count: 1 },
	];

	const first = await get("?groupBy=decade&limit=2&page=1");
	const second = await get("?groupBy=decade&limit=2&page=2");
	const third = await get("?groupBy=decade&limit=2&page=3");

	expect(first.body.total).toBe(5);
	expect(first.body.groups).toEqual(expectedGroups);
	expect(first.body.data.map((row) => row.id)).toEqual(["m-99", "m-90"]);
	expect(second.body.groups).toEqual(expectedGroups);
	expect(second.body.data.map((row) => row.id)).toEqual(["m-08", "m-00"]);
	expect(third.body.data.map((row) => row.id)).toEqual(["m-20"]);
});

test("foldersFirst orders by library path before the requested title sort", async () => {
	const plain = await get("?limit=10&sortBy=title&sortOrder=asc");
	const folders = await get("?limit=10&sortBy=title&sortOrder=asc&foldersFirst=true");

	expect(plain.body.data.map((row) => row.id)).toEqual(["m-99", "m-08", "m-20", "m-00", "m-90"]);
	expect(folders.body.data.map((row) => row.id)).toEqual(["m-00", "m-90", "m-99", "m-08", "m-20"]);
	expect(folders.body.groups).toBeUndefined();
});

test("foldersFirst orders by library path, trailing-slash folder after its parent, pathless titles last", async () => {
	await insertLibraries(client(), [
		{ id: "lib-slash", name: "Slash", type: "movies" },
		{ id: "lib-nopath", name: "NoPath", type: "movies" },
		{ id: "lib-empty", name: "Empty", type: "movies" },
	]);
	await insertLibraryPaths(client(), [
		{ id: "lp-slash", libraryId: "lib-slash", stableKey: "lp-slash", path: "/alpha/" },
		{ id: "lp-empty", libraryId: "lib-empty", stableKey: "lp-empty", path: "/0-empty" },
	]);
	await insertMetadata(client(), [
		{
			id: "m-slash",
			stableKey: "m-slash",
			title: "Aardvark",
			type: "movie" as const,
			releaseDate: "2021-05-01",
			latestMediaCreatedAt: new Date("2024-01-01T00:00:00.000Z"),
		},
		{
			id: "m-nopath",
			stableKey: "m-nopath",
			title: "Aaaa",
			type: "movie" as const,
			releaseDate: "2021-05-01",
			latestMediaCreatedAt: new Date("2024-01-01T00:00:00.000Z"),
		},
	]);
	await client()
		.insert(schema.movies)
		.values([
			{ id: "movie-m-slash", stableKey: "movie-m-slash", metadataId: "m-slash" },
			{ id: "movie-m-nopath", stableKey: "movie-m-nopath", metadataId: "m-nopath" },
		]);
	await insertMediaFiles(client(), [
		{
			id: "f-m-slash",
			libraryId: "lib-slash",
			metadataId: "m-slash",
			movieId: "movie-m-slash",
			filePath: "/alpha/aardvark.mkv",
			fileName: "aardvark.mkv",
		},
		{
			id: "f-m-nopath",
			libraryId: "lib-nopath",
			metadataId: "m-nopath",
			movieId: "movie-m-nopath",
			filePath: "/nowhere/aaaa.mkv",
			fileName: "aaaa.mkv",
		},
	]);
	await backfillFolderPath();

	const { status, body } = await get("?limit=20&sortBy=title&sortOrder=asc&foldersFirst=true");

	expect(status).toBe(200);
	// The empty library (path, no files) contributes no titles.
	expect(body.total).toBe(7);
	expect(body.data.map((row) => row.id)).toEqual(["m-00", "m-90", "m-slash", "m-99", "m-08", "m-20", "m-nopath"]);
});

test("q matches a title prefix through the catalog's existing FTS search", async () => {
	const prefix = await get("?q=Zet&limit=10");
	const other = await get("?q=Omeg&limit=10");

	expect(prefix.status).toBe(200);
	expect(prefix.body.data.map((row) => row.id)).toEqual(["m-90"]);
	expect(other.body.data.map((row) => row.id)).toEqual(["m-00"]);
});
