// awaits: sequential-file — each request depends on the write or the ETag before it
import { afterEach, beforeEach, expect, test } from "bun:test";

import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";

import { stubSignedInSession } from "../../tests/helpers/better-auth-session.helper";
import { insertMovieMediaFile } from "../../tests/helpers/media.fixture";
import { insertProfiles, insertUsers } from "../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../tests/helpers/test-database.helper";

const { createHttpApp } = await import("./http-app.factory");
const app = createHttpApp();
const { client } = useTestDatabase();
const stubs: Array<{ restore(): void }> = [];

async function send(path: string, init: { method?: string; etag?: string | null; body?: unknown } = {}): Promise<Response> {
	const headers = new Headers({ authorization: "Bearer test", "x-profile-id": "profile-1" });
	if (init.etag) headers.set("if-none-match", init.etag);
	const payload = init.body === undefined ? undefined : JSON.stringify(init.body);
	if (payload !== undefined) {
		headers.set("content-type", "application/json");
		headers.set("content-length", String(Buffer.byteLength(payload)));
	}

	return await app.handle(
		new Request(`http://localhost${path}`, { method: init.method ?? "GET", headers, ...(payload === undefined ? {} : { body: payload }) }),
	);
}

beforeEach(async () => {
	invalidateResponseBodies();
	profilesRepository.invalidateCached("profile-1");
	stubs.push(stubSignedInSession("user-1"));
	await insertUsers(client(), { id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true });
	await insertProfiles(client(), [{ id: "profile-1", userId: "user-1", name: "Adult" }]);
	await insertMovieMediaFile(client(), "/media/a.mkv", "movie-a");
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	profilesRepository.invalidateCached("profile-1");
	invalidateResponseBodies();
});

test("a client revalidating a title sees its own watchlist write at once", async () => {
	const path = "/v1/metadata/movie-a?include=state";
	const before = await send(path);
	const beforeHit = await send(path);
	for (const response of [before, beforeHit]) expect(response.headers.get("Cache-Control")).toBe("private, no-cache");
	expect((await send(path, { etag: before.headers.get("ETag") })).status).toBe(304);

	expect((await send("/v1/me/playlists/default/items", { method: "POST", body: { metadataId: "movie-a" } })).status).toBe(200);

	const after = await send(path, { etag: before.headers.get("ETag") });
	expect(after.status).toBe(200);
	expect(((await after.json()) as { state: { inDefaultList: boolean } }).state.inDefaultList).toBe(true);
	const unchanged = await send(path, { etag: after.headers.get("ETag") });
	expect(unchanged.status).toBe(304);
	expect(unchanged.headers.get("Cache-Control")).toBe("private, no-cache");
});
