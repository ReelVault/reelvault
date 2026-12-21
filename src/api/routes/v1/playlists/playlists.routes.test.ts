// awaits: sequential-file — the session, profiles and playlists are written before each request
import { afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";

import { seedTwoAccounts } from "../../../../../tests/helpers/accounts.fixture";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { setContentRating } from "../../../../../tests/helpers/kids-policy.fixture";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import { playlistSeed } from "../../../../../tests/helpers/playlists.fixture";
import { insertPlaylistItems, insertPlaylists, selectPlaylistItems, selectPlaylists } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";

const { playlistsRoutes: routes } = await import("./playlists.routes");
const app = new Elysia().use(domainErrorsMiddleware).use(routes);
const { client } = useTestDatabase();
const stubs: MethodStub[] = [];

/** Sends a request as the signed-in user of profile-1, the profile the playlists below belong to. */
async function send(method: string, path: string, body?: unknown): Promise<Response> {
	const init: RequestInit = {
		method,
		headers: { authorization: "Bearer test", "x-profile-id": "profile-1", "content-type": "application/json" },
	};
	if (body !== undefined) init.body = JSON.stringify(body);

	return await app.handle(new Request(`http://localhost${path}`, init));
}

beforeEach(async () => {
	stubs.push(stubSignedInSession("user-1"));
	await seedTwoAccounts(client());
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
});

test("refuses a playlist request without a signed-in session", async () => {
	for (const stub of stubs.splice(0)) stub.restore();

	const response = await app.handle(new Request("http://localhost/me/playlists"));

	expect(response.status).toBe(401);
	expect(await response.json()).toMatchObject({ code: "auth.session_invalid" });
});

test("creates a playlist and answers with the SDK playlist shape", async () => {
	const response = await send("POST", "/me/playlists", { name: "Weekend" });

	expect(response.status).toBe(200);
	const body = (await response.json()) as { id: string; name: string; description: string | null; itemCount: number; createdAt: string };
	expect(body).toMatchObject({ name: "Weekend", description: null, itemCount: 0 });
	const rows = await selectPlaylists(client());
	expect([{ id: body.id, createdAt: body.createdAt }]).toEqual(rows.map((row) => ({ id: row.id, createdAt: row.createdAt.toISOString() })));
});

test("lists the active profile's playlists in one page", async () => {
	await insertPlaylists(client(), playlistSeed("playlist-1", "profile-1", "Weekend", "2026-01-01T00:00:00Z"));

	const response = await send("GET", "/me/playlists");

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		page: 1,
		limit: 100,
		total: 1,
		hasMore: false,
		data: [{ id: "playlist-1", name: "Weekend", itemCount: 0 }],
	});
});

test("answers a reorder that leaves out a visible item with a validation error", async () => {
	await insertPlaylists(client(), playlistSeed("playlist-1", "profile-1", "Weekend", "2026-01-01T00:00:00Z"));
	await insertPlaylistItems(client(), {
		id: "item-1",
		playlistId: "playlist-1",
		metadataId: "movie-g",
		position: 0,
		addedAt: new Date("2026-01-01T00:00:00Z"),
	});

	const response = await send("PUT", "/me/playlists/playlist-1/items/order", { itemIds: [] });

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "playlists.reorder_mismatch" });
});

test("reorders a default list holding more than the custom-list cap, and refuses more ids than the reorder bound", async () => {
	await insertPlaylists(client(), {
		...playlistSeed("default-1", "profile-1", "Weekend", "2026-01-01T00:00:00Z"),
		kind: "watchlist",
		name: null,
	});
	const itemIds = Array.from({ length: 501 }, (_, index) => `item-${index}`);
	await insertPlaylistItems(
		client(),
		itemIds.map((id, index) => ({
			id,
			playlistId: "default-1",
			metadataId: `movie-${index}`,
			position: index,
			addedAt: new Date("2026-01-01T00:00:00Z"),
		})),
	);

	const response = await send("PUT", "/me/playlists/default-1/items/order", { itemIds: itemIds.toReversed() });

	expect(response.status).toBe(204);
	const ordered = (await selectPlaylistItems(client())).toSorted((left, right) => left.position - right.position);
	expect({ first: ordered[0]?.id, last: ordered.at(-1)?.id }).toEqual({ first: "item-500", last: "item-0" });

	const overflow = await send("PUT", "/me/playlists/default-1/items/order", {
		itemIds: Array.from({ length: 5001 }, (_, index) => `overflow-${index}`),
	});

	expect(overflow.status).toBe(400);
	expect(await overflow.json()).toMatchObject({ code: "validation.invalid_request" });
});

test("answers another profile's playlist as not found", async () => {
	await insertPlaylists(client(), playlistSeed("playlist-2", "profile-2", "Theirs", "2026-01-01T00:00:00Z"));

	const response = await send("GET", "/me/playlists/playlist-2/items");

	expect(response.status).toBe(404);
	expect(await response.json()).toMatchObject({ code: "playlists.not_found" });
});

test("adds each item's card with include=metadata, projected by fields, and none without it", async () => {
	await setContentRating(client(), "movie-g", "G");
	await insertPlaylists(client(), playlistSeed("playlist-1", "profile-1", "Weekend", "2026-01-01T00:00:00Z"));
	await insertPlaylistItems(client(), {
		id: "item-1",
		playlistId: "playlist-1",
		metadataId: "movie-g",
		position: 0,
		addedAt: new Date("2026-01-01T00:00:00Z"),
	});

	const plain = (await (await send("GET", "/me/playlists/playlist-1/items")).json()) as { data: Array<{ metadata?: unknown }> };
	const withCards = await send("GET", "/me/playlists/playlist-1/items?include=metadata&fields=title");
	const body = (await withCards.json()) as { data: Array<{ metadataId: string; metadata?: Record<string, unknown> }> };

	expect({
		status: withCards.status,
		plainHasCard: plain.data[0] !== undefined && "metadata" in plain.data[0],
		cardId: body.data[0]?.metadata?.id,
		cardKeys: Object.keys(body.data[0]?.metadata ?? {}).toSorted(),
	}).toEqual({ status: 200, plainHasCard: false, cardId: "movie-g", cardKeys: ["id", "title"] });
});

test("refuses an unknown include on a playlist's items", async () => {
	await insertPlaylists(client(), playlistSeed("playlist-1", "profile-1", "Weekend", "2026-01-01T00:00:00Z"));

	const response = await send("GET", "/me/playlists/playlist-1/items?include=bogus");

	expect({ status: response.status, body: await response.json() }).toMatchObject({
		status: 400,
		body: { code: "validation.invalid_include" },
	});
});
