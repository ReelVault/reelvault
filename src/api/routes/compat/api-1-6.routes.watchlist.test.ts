// awaits: sequential-file — the account and titles are seeded before each request
import { afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { rateLimitMiddleware } from "@/api/middleware/http/rate-limit.middleware";

import { seedTwoAccounts } from "../../../../tests/helpers/accounts.fixture";
import { stubNoProfileSessionLocks, stubSignedInSession } from "../../../../tests/helpers/better-auth-session.helper";
import type { MethodStub } from "../../../../tests/helpers/method-stub.helper";
import { insertMetadata, selectPlaylistItems, selectPlaylists } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { playlistsRoutes } from "../v1/playlists/playlists.routes";
import { createLegacyApiRoutes } from "./api-1-6.routes";

const db = useTestDatabase();
const stubs: MethodStub[] = [];

/** The 1.7 slice the watchlist compat routes dispatch to: the real playlist routes plus the `/me` the list read asks for the profile id. */
const inner = new Elysia({ prefix: "/v1" })
	.use(domainErrorsMiddleware)
	.use(rateLimitMiddleware)
	.get("/me", () => ({ user: { id: "user-1" }, profile: { id: "profile-1" } }))
	.use(playlistsRoutes);

const app = new Elysia().use(domainErrorsMiddleware).use(createLegacyApiRoutes((request) => inner.handle(request)));

function legacy(method: string, path: string, body?: unknown): Promise<Response> {
	const headers: Record<string, string> = { authorization: "Bearer test", "x-profile-id": "profile-1" };
	const init: RequestInit = { method, headers };
	if (body !== undefined) {
		headers["content-type"] = "application/json";
		init.body = JSON.stringify(body);
	}

	return app.handle(new Request(`http://localhost/v1${path}`, init));
}

beforeEach(async () => {
	stubs.push(stubSignedInSession("user-1"), stubNoProfileSessionLocks());
	await seedTwoAccounts(db.client());
	await insertMetadata(db.client(), [
		{ id: "movie-1", stableKey: "movie-1", title: "First", type: "movie", releaseDate: "2020-01-01" },
		{ id: "movie-2", stableKey: "movie-2", title: "Second", type: "movie", releaseDate: "2021-01-01" },
	]);
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

/** Stored default-list items of profile-1 in playlist order. */
async function storedDefaultListItems(): Promise<string[]> {
	const list = (await selectPlaylists(db.client())).find((row) => row.profileId === "profile-1" && row.kind === "watchlist");
	if (!list) return [];

	return (await selectPlaylistItems(db.client()))
		.filter((row) => row.playlistId === list.id)
		.toSorted((a, b) => a.position - b.position)
		.map((row) => row.metadataId);
}

test("a 1.6 watchlist add answers { success } and puts the title on the default list", async () => {
	const response = await legacy("POST", "/me/watchlist", { metadataId: "movie-1" });
	const stored = await (await legacy("GET", "/me/watchlist/movie-1")).json();

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ success: true });
	expect(stored).toEqual({ inWatchlist: true });
	expect(await storedDefaultListItems()).toEqual(["movie-1"]);
});

test("the 1.6 watchlist list answers legacy rows newest first with per-type counts", async () => {
	await legacy("POST", "/me/watchlist", { metadataId: "movie-1" });
	await legacy("POST", "/me/watchlist", { metadataId: "movie-2" });

	const body = await (await legacy("GET", "/me/watchlist")).json();

	expect(body).toMatchObject({ page: 1, limit: 20, total: 2, counts: { movie: 2, tv_show: 0 } });
	expect(body.data.map((row: { metadataId: string }) => row.metadataId)).toEqual(["movie-2", "movie-1"]);
	expect(body.data[0]).toMatchObject({ profileId: "profile-1", createdAt: body.data[0].createdAt, updatedAt: body.data[0].createdAt });
	expect(Object.keys(body.data[0]).toSorted()).toEqual(["createdAt", "id", "metadataId", "profileId", "updatedAt"]);
});

test("the 1.6 watchlist list pages by save time without loading the whole list", async () => {
	await legacy("POST", "/me/watchlist", { metadataId: "movie-1" });
	await legacy("POST", "/me/watchlist", { metadataId: "movie-2" });

	const first = await (await legacy("GET", "/me/watchlist?page=1&limit=1")).json();
	const second = await (await legacy("GET", "/me/watchlist?page=2&limit=1")).json();

	expect(first.total).toBe(2);
	expect(first.data.map((row: { metadataId: string }) => row.metadataId)).toEqual(["movie-2"]);
	expect(second.data.map((row: { metadataId: string }) => row.metadataId)).toEqual(["movie-1"]);
});

test("the 1.6 watchlist list still sorts by title through the whole list when the metadata order is asked for", async () => {
	await legacy("POST", "/me/watchlist", { metadataId: "movie-1" });
	await legacy("POST", "/me/watchlist", { metadataId: "movie-2" });

	// The default (save time, newest first) would lead with movie-2; the title order leads with "First".
	const body = await (await legacy("GET", "/me/watchlist?sortBy=title&sortOrder=asc&hydrate=true")).json();

	expect(body.data.map((row: { metadataId: string }) => row.metadataId)).toEqual(["movie-1", "movie-2"]);
});

test("the 1.6 watchlist toggle and removal answer the legacy shapes against the default list", async () => {
	const first = await (await legacy("POST", "/me/watchlist/toggle", { metadataId: "movie-1" })).json();
	const onList = await (await legacy("GET", "/me/watchlist/movie-1")).json();
	const second = await (await legacy("POST", "/me/watchlist/toggle", { metadataId: "movie-1" })).json();
	const removed = await legacy("DELETE", "/me/watchlist/movie-1");

	expect([first, second]).toEqual([{ added: true }, { added: false }]);
	expect(onList).toEqual({ inWatchlist: true });
	expect(removed.status).toBe(200);
	expect(await removed.json()).toEqual({ success: true, removed: true });
	expect(await storedDefaultListItems()).toEqual([]);
});

test("the 1.6 watchlist bulk route adds and removes through the default list bulk routes", async () => {
	const bulk = await legacy("POST", "/me/watchlist/bulk", { add: ["movie-1", "movie-2"] });

	expect(await bulk.json()).toEqual({ success: true, added: 2, removed: 0 });
	expect(await storedDefaultListItems()).toEqual(["movie-1", "movie-2"]);

	const cleared = await legacy("DELETE", "/me/watchlist");

	expect(await cleared.json()).toEqual({ success: true, removed: 2 });
	expect(await storedDefaultListItems()).toEqual([]);
});
