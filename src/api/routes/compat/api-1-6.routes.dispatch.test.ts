import { beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { buildJsonResponse } from "@/api/utils/etag.utils";
import { createLegacyApiRoutes } from "./api-1-6.routes";
import { lazyRequestParts } from "./api-1-6.utils";
import { ACCOUNT_REWRITES } from "./api-1-6-account.definitions";
import { ME_REWRITES } from "./api-1-6-me.definitions";

interface InnerRequest {
	method: string;
	url: string;
	acceptEncoding: string | null;
	contentType: string | null;
	body: Uint8Array;
}

const innerRequests: InnerRequest[] = [];
const PAD = "x".repeat(2048);

/** Canned 1.7 answers keyed by the inner path; padded past 1 KiB so the real builder compresses them when asked. */
function canned(pathname: string): { status: number; body: unknown } {
	if (pathname === "/v1/metadata") {
		return {
			status: 200,
			body: { data: [{ id: "m1", state: { status: "watched", progressPercent: 50, inWatchlist: true } }], pad: PAD },
		};
	}
	if (pathname === "/v1/search") {
		return { status: 200, body: { data: [{ id: "m1", title: "Movie", type: "movie" }], pad: PAD } };
	}
	if (pathname.startsWith("/v1/discover/")) {
		return { status: 200, body: { data: [{ id: "m1" }], pad: PAD } };
	}
	if (pathname === "/v1/server") return { status: 200, body: { version: "1.7.0", pad: PAD } };
	if (pathname === "/v1/setup") return { status: 200, body: { completed: true, next: "app", pad: PAD } };
	if (pathname === "/v1/announcement") return { status: 404, body: { code: "not_found" } };
	if (pathname === "/v1/me") return { status: 200, body: { user: { id: "user-1" }, profile: { id: "profile-1" } } };
	if (pathname === "/v1/me/permissions") return { status: 200, body: { canBrowse: true } };
	if (pathname === "/v1/me/navigation") return { status: 200, body: { admin: [], user: [], hidden: [], pluginPages: [] } };
	if (pathname === "/v1/me/profiles/profile-1/preferences") return { status: 200, body: { theme: "dark" } };

	return { status: 200, body: { ok: true, data: [], pad: PAD } };
}

/** The 1.7 router stand-in: answers exactly as `buildJsonResponse` does, compressed bytes included. */
async function fakeDispatch(request: Request): Promise<Response> {
	const body = new Uint8Array(await request.arrayBuffer());
	innerRequests.push({
		method: request.method,
		url: request.url,
		acceptEncoding: request.headers.get("accept-encoding"),
		contentType: request.headers.get("content-type"),
		body,
	});
	const { status, body: payload } = canned(new URL(request.url).pathname);
	if (status !== 200) {
		return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
	}

	return buildJsonResponse({
		body: JSON.stringify(payload),
		etag: '"compat-dispatch-test"',
		cacheControl: "private, no-cache",
		vary: "Accept-Encoding, Cookie",
		acceptEncoding: request.headers.get("accept-encoding") ?? "",
		ifNoneMatch: null,
	});
}

const app = new Elysia().use(createLegacyApiRoutes(fakeDispatch));

beforeEach(() => {
	innerRequests.length = 0;
});

function firstInner(): InnerRequest {
	const [first] = innerRequests;
	if (first === undefined) throw new Error("Expected the 1.6 route to dispatch an inner request");

	return first;
}

const GZIP = { "accept-encoding": "gzip" };

test("a 1.6 status route answers a compressed 1.7 response as it answers a plain one", async () => {
	const compressed = await app.handle(new Request("http://localhost/v1/me/watch-statuses?ids=m1", { headers: GZIP }));
	const plain = await app.handle(new Request("http://localhost/v1/me/watch-statuses?ids=m1"));

	expect(compressed.status).toBe(200);
	expect(await compressed.json()).toEqual({ statuses: [{ metadataId: "m1", status: "watched", progressPercent: 50 }] });
	expect(await plain.json()).toEqual({ statuses: [{ metadataId: "m1", status: "watched", progressPercent: 50 }] });
});

test("a 1.6 route that re-serializes its answer never asks its 1.7 route for compressed bytes", async () => {
	const response = await app.handle(new Request("http://localhost/v1/me/watch-statuses?ids=m1", { headers: GZIP }));

	expect(response.status).toBe(200);
	expect(firstInner().acceptEncoding).toBeNull();
});

test("the 1.6 discover page composes compressed 1.7 sections as plain ones", async () => {
	const response = await app.handle(new Request("http://localhost/v1/discover", { headers: GZIP }));

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({
		recentlyAddedMovies: [{ id: "m1" }],
		recentlyAddedShows: [{ id: "m1" }],
		recommendations: [{ id: "m1" }],
		recommendationReasons: [],
		recommendedMovies: [{ id: "m1" }],
		recommendedShows: [{ id: "m1" }],
		trending: [{ id: "m1" }],
	});
});

test("the 1.6 bootstrap composes compressed 1.7 answers as plain ones", async () => {
	const response = await app.handle(new Request("http://localhost/v1/bootstrap", { headers: GZIP }));
	const body = await response.json();

	expect(response.status).toBe(200);
	expect(body.announcement).toBeNull();
	expect(body.setup.next).toBe("app");
	expect(body.server.version).toBe("1.7.0");
	expect(body.session.user.id).toBe("user-1");
	expect(body.session.profile.id).toBe("profile-1");
	expect(body.preferences.effective.theme).toBe("dark");
});

test("a 1.6 pass-through route still answers with negotiated compression", async () => {
	const response = await app.handle(new Request("http://localhost/v1/profiles/p1", { headers: GZIP }));
	const compressed = new Uint8Array(await response.arrayBuffer());
	const parsed: unknown = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(compressed)));

	expect(response.headers.get("content-encoding")).toBe("gzip");
	expect(firstInner().acceptEncoding).toBe("gzip");
	expect(parsed).toEqual({ ok: true, data: [], pad: PAD });
});

test("an upload through a 1.6 route reaches its 1.7 route byte for byte", async () => {
	const bytes = new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0x61, 0xc3, 0x28, 0x0a]);
	const response = await app.handle(
		new Request("http://localhost/v1/profiles/p1/avatar", {
			method: "POST",
			headers: { "content-type": "application/octet-stream" },
			body: bytes,
		}),
	);

	expect(response.status).toBe(200);
	expect(firstInner().method).toBe("PUT");
	expect(firstInner().contentType).toBe("application/octet-stream");
	expect(firstInner().body).toEqual(bytes);
});

test("a JSON body a 1.6 route forwards unchanged reaches its 1.7 route with its original bytes", async () => {
	const sent = '{ "type": "web-push",  "token": "t" }';

	await app.handle(
		new Request("http://localhost/v1/notifications/devices", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: sent,
		}),
	);

	expect(firstInner().contentType).toBe("application/json");
	expect(new TextDecoder().decode(firstInner().body)).toBe(sent);
});

test("a reshaped 1.6 body reaches its 1.7 route as the reshaped JSON", async () => {
	await app.handle(
		new Request("http://localhost/v1/downloads/bulk", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: '{ "action": "cancel", "jobIds": ["j1"], "extra": true }',
		}),
	);

	expect(firstInner().url).toBe("http://localhost/v1/me/downloads/bulk-cancel");
	expect(new TextDecoder().decode(firstInner().body)).toBe('{"jobIds":["j1"]}');
});

test("a 1.6 route that becomes a DELETE still forwards its JSON body", async () => {
	const sent = '{ "keys": ["theme"] }';

	await app.handle(
		new Request("http://localhost/v1/admin/plugins/p1/config/reset", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: sent,
		}),
	);

	expect(firstInner().method).toBe("DELETE");
	expect(firstInner().url).toBe("http://localhost/v1/admin/plugins/p1/config");
	expect(new TextDecoder().decode(firstInner().body)).toBe(sent);
});

test("repeated query keys keep their last value through a 1.6 route", async () => {
	await app.handle(new Request("http://localhost/v1/profiles/p1?x=1&x=2"));

	expect(firstInner().url).toBe("http://localhost/v1/me/profiles/p1?x=2");
});

test("a 1.6 body is parsed when a route first reads it, not when the request arrives", () => {
	const view = new TextEncoder().encode('{"level":1}');
	const source = lazyRequestParts({}, new URLSearchParams(), "", view.buffer);
	view.set(new TextEncoder().encode('{"level":2}'));

	expect(source.parts.body).toEqual({ level: 2 });
});

test("repeated reads of a 1.6 body return the same parsed value a route forwards", () => {
	const source = lazyRequestParts({}, new URLSearchParams(), "", new TextEncoder().encode('{"level":1}').buffer);
	const first: unknown = source.parts.body;
	const second: unknown = source.parts.body;

	expect(second).toBe(first);
	expect(first).toEqual({ level: 1 });
});

test("a bodyless 1.6 route leaves the caller's body unread", () => {
	const rewrite = ME_REWRITES.find((entry) => "to" in entry && entry.from === "/profiles/:profileId");
	if (rewrite === undefined || !("to" in rewrite)) throw new Error("Expected the moved profile route in ME_REWRITES");
	const source = lazyRequestParts({ profileId: "p1" }, new URLSearchParams(), "", new TextEncoder().encode('{"level":1}').buffer);
	const target = rewrite.to(source.parts);

	expect(target.method).toBe("GET");
	expect(target.path).toBe("/me/profiles/p1");
	expect(source.parsedBody).toBeUndefined();
});

test("a raw 1.6 upload route leaves the caller's bytes undecoded", () => {
	const rewrite = ACCOUNT_REWRITES.find((entry) => entry.from === "/profiles/:profileId/avatar");
	if (rewrite === undefined) throw new Error("Expected the avatar route in ACCOUNT_REWRITES");
	// Bytes that would parse if decoded: only an unread body leaves `parsedBody` undefined.
	const source = lazyRequestParts({ profileId: "p1" }, new URLSearchParams(), "", new TextEncoder().encode('{"level":1}').buffer);
	const target = rewrite.to(source.parts);

	expect(target.raw).toBe(true);
	expect(source.parsedBody).toBeUndefined();
});
