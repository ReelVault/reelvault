import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets, rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { buildJsonResponse } from "@/api/utils/etag.utils";
import { invalidateSessionCache } from "@/integrations/better-auth/better-auth.session-cache";
import { sessionResolver } from "@/services/auth/sessions/session-resolver.service";
import { metadataService } from "@/services/catalog/metadata/metadata.service";
import { metadataRefreshQueueService } from "@/services/catalog/metadata/refresh/metadata-refresh-queue.service";

import { stubNoProfileSessionLocks, stubSignedInSession } from "../../../../tests/helpers/better-auth-session.helper";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { ACCOUNT_REWRITES } from "./api-1-6-account.definitions";
import { ME_REWRITES } from "./api-1-6-me.definitions";
import { OuterBodyRequiredError } from "./api-1-6.errors";
import { createLegacyApiRoutes } from "./api-1-6.routes";
import { lazyRequestParts, verifyTotpTarget } from "./api-1-6.utils";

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
	const contentType = request.headers.get("content-type");
	let body: Uint8Array;
	if (contentType?.includes("multipart/form-data")) {
		// The boundary is minted per request; record the parsed entries instead of the raw multipart bytes.
		const form = await request.formData();
		const entries: unknown[] = [];
		for (const key of form.keys()) {
			const value = form.get(key);
			if (value instanceof File) entries.push([key, value.name, value.type, value.size, await value.text()]);
			else entries.push([key, value]);
		}
		body = new TextEncoder().encode(`FORM:${JSON.stringify(entries)}`);
	} else {
		body = new Uint8Array(await request.arrayBuffer());
	}
	innerRequests.push({
		method: request.method,
		url: request.url,
		acceptEncoding: request.headers.get("accept-encoding"),
		contentType,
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

test("a 1.6 admin password change answers the 1.6 { success } shape of the 1.7 204", async () => {
	const response = await app.handle(
		new Request("http://localhost/v1/admin/users/user-1/password", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ newPassword: "new-password-123" }),
		}),
	);

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ success: true });
	expect(firstInner().method).toBe("PUT");
	expect(new URL(firstInner().url).pathname).toBe("/v1/admin/users/user-1/password");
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

test("a raw upload is dispatched to its 1.7 route before the caller's body has finished arriving", async () => {
	let releaseSecondPull: (() => void) | undefined;
	const secondPullGate = new Promise<void>((resolve) => {
		releaseSecondPull = resolve;
	});
	let signalSecondPull: (() => void) | undefined;
	const secondPull = new Promise<void>((resolve) => {
		signalSecondPull = resolve;
	});
	let pulls = 0;
	let dispatched = false;
	let innerText = "";
	const body = new ReadableStream<Uint8Array>({
		async pull(controller) {
			pulls++;
			if (pulls === 1) {
				controller.enqueue(new TextEncoder().encode("ab"));
				return;
			}
			if (pulls === 2) {
				signalSecondPull?.();
				await secondPullGate;
				controller.enqueue(new TextEncoder().encode("cd"));
				return;
			}
			controller.close();
		},
	});
	const streamingApp = new Elysia().use(
		createLegacyApiRoutes(async (request) => {
			dispatched = true;
			releaseSecondPull?.();
			innerText = await request.text();

			return Response.json({ ok: true });
		}),
	);
	const init: RequestInit & { duplex: "half" } = {
		method: "POST",
		headers: { "content-type": "application/octet-stream" },
		body,
		duplex: "half",
	};
	const pending = streamingApp.handle(new Request("http://localhost/v1/profiles/p1/avatar", init));

	await secondPull;

	// The second pull can only happen inside the inner read, so dispatch preceded it: the 1.6 route
	// forwards the stream instead of buffering the whole upload before dispatching.
	expect(dispatched).toBe(true);
	const response = await pending;
	expect(response.status).toBe(200);
	expect(innerText).toBe("abcd");
});

test("an upload aborted mid-body settles its 1.7 dispatch with the abort", async () => {
	let pulls = 0;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			pulls++;
			if (pulls === 1) controller.enqueue(new TextEncoder().encode("ab"));
			else controller.error(new DOMException("aborted", "AbortError"));
		},
	});
	let dispatched = false;
	let innerErrorName = "";
	const abortingApp = new Elysia().use(
		createLegacyApiRoutes(async (request) => {
			dispatched = true;
			try {
				await request.text();
			} catch (error) {
				innerErrorName = error instanceof Error ? error.name : String(error);

				return new Response("aborted", { status: 500 });
			}

			return Response.json({ ok: true });
		}),
	);
	const init: RequestInit & { duplex: "half" } = {
		method: "POST",
		headers: { "content-type": "application/octet-stream" },
		body,
		duplex: "half",
	};
	const response = await abortingApp.handle(new Request("http://localhost/v1/profiles/p1/avatar", init));

	expect(response.status).toBe(500);
	expect(dispatched).toBe(true);
	expect(innerErrorName).toBe("AbortError");
});

test("the artwork upload rebuilds the form from the caller's formData and dispatches the file alone", async () => {
	const form = new FormData();
	form.set("type", "poster");
	form.set("file", new File(["hello-file-bytes"], "pic.jpg", { type: "image/jpeg" }));
	const response = await app.handle(new Request("http://localhost/v1/metadata/m1/images/upload", { method: "POST", body: form }));

	expect(response.status).toBe(200);
	expect(response.headers.get("deprecation")).toBe("true");
	expect(firstInner().method).toBe("PUT");
	expect(firstInner().url).toBe("http://localhost/v1/metadata/m1/images/poster");
	expect(new TextDecoder().decode(firstInner().body)).toBe('FORM:[["file","pic.jpg","image/jpeg",16,"hello-file-bytes"]]');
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
	expect(new TextDecoder().decode(firstInner().body)).toBe('{"ids":["j1"]}');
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

test("repeated query keys reach the 1.7 route as sent through a moved 1.6 route", async () => {
	await app.handle(new Request("http://localhost/v1/profiles/p1?x=1&x=2"));

	expect(firstInner().url).toBe("http://localhost/v1/me/profiles/p1?x=1&x=2");
});

test("an identity content route forwards the caller's query string as sent", async () => {
	await app.handle(new Request("http://localhost/v1/me/watched-history/insights?year=2026&x=1&x=2&q=a%20b+c&bare&empty="));

	expect(firstInner().url).toBe("http://localhost/v1/me/insights?year=2026&x=1&x=2&q=a%20b+c&bare&empty=");
});

test("a plugin route forwards the caller's query string as sent", async () => {
	await app.handle(new Request("http://localhost/v1/plugins/plug1/status?x=1&x=2&q=a%20b&bare"));

	expect(firstInner().url).toBe("http://localhost/v1/ext/plug1/status?x=1&x=2&q=a%20b&bare");
});

test("a route that transforms its query still collapses repeated keys and rewrites unreadOnly", async () => {
	await app.handle(new Request("http://localhost/v1/notifications?unreadOnly=true&foo=1&foo=2&read=true"));

	expect(firstInner().url).toBe("http://localhost/v1/me/notifications?foo=2&read=false");
});

test("a 1.6 body is parsed when a route first reads it, not when the request arrives", () => {
	const view = new TextEncoder().encode('{"level":1}');
	const source = lazyRequestParts({}, "http://localhost/v1/x", "", view.buffer);
	view.set(new TextEncoder().encode('{"level":2}'));

	expect(source.parts.body).toEqual({ level: 2 });
});

test("repeated reads of a 1.6 body return the same parsed value a route forwards", () => {
	const source = lazyRequestParts({}, "http://localhost/v1/x", "", new TextEncoder().encode('{"level":1}').buffer);
	const first: unknown = source.parts.body;
	const second: unknown = source.parts.body;

	expect(second).toBe(first);
	expect(first).toEqual({ level: 1 });
});

test("a bodyless 1.6 route leaves the caller's body unread", () => {
	const rewrite = ME_REWRITES.find((entry) => "to" in entry && entry.from === "/profiles/:profileId");
	if (rewrite === undefined || !("to" in rewrite)) throw new Error("Expected the moved profile route in ME_REWRITES");
	const source = lazyRequestParts(
		{ profileId: "p1" },
		"http://localhost/v1/profiles/p1",
		"",
		new TextEncoder().encode('{"level":1}').buffer,
	);
	const target = rewrite.to(source.parts);

	expect(target.method).toBe("GET");
	expect(target.path).toBe("/me/profiles/p1");
	expect(source.parsedBody).toBeUndefined();
});

test("a GET 1.6 request's outer body is never read, so its bytes survive the answer", async () => {
	// Bun's Request carries a body on a GET, as a raw client can send one; fetch's init typing does not,
	// so the request is built as a POST and re-wrapped as a GET.
	const posted = new Request("http://localhost/v1/profiles/p1", { method: "POST", body: '{"ignored":true}' });
	const request = new Request(posted, { method: "GET" });
	const response = await app.handle(request);

	expect(response.status).toBe(200);
	expect(firstInner().method).toBe("GET");
	expect(firstInner().url).toBe("http://localhost/v1/me/profiles/p1");
	expect(firstInner().body).toEqual(new Uint8Array([]));
	// The non-read itself is the invariant: the caller's bytes were never consumed to build this answer.
	expect(request.bodyUsed).toBe(false);
	expect(await request.text()).toBe('{"ignored":true}');
});

test("parts built without the caller's bytes refuse a body read instead of inventing one", () => {
	const source = lazyRequestParts({ profileId: "p1" }, "http://localhost/v1/profiles/p1", "", undefined);

	expect(() => source.parts.body).toThrow(OuterBodyRequiredError);
	expect(() => source.parts.bodyText).toThrow(OuterBodyRequiredError);
	expect(source.parsedBody).toBeUndefined();
});

test("the cookie header is read only when a route reads parts.cookie, and only once", () => {
	let reads = 0;
	const source = lazyRequestParts(
		{},
		"http://localhost/v1/x",
		() => {
			reads++;
			return "better-auth.two_factor=challenge";
		},
		new ArrayBuffer(0),
	);

	expect(reads).toBe(0);
	expect(source.parts.cookie).toBe("better-auth.two_factor=challenge");
	expect(source.parts.cookie).toBe("better-auth.two_factor=challenge");
	expect(reads).toBe(1);
});

test("the sign-in challenge cookie decides the two-factor target when the route reads it", () => {
	let reads = 0;
	const source = lazyRequestParts(
		{},
		"http://localhost/v1/auth/two-factor",
		() => {
			reads++;
			return "better-auth.two_factor=challenge";
		},
		new TextEncoder().encode('{"code":"123456"}').buffer,
	);

	const target = verifyTotpTarget(source.parts);

	expect(target).toEqual({ method: "POST", path: "/auth/two-factor/verify", body: { method: "totp", code: "123456" } });
	expect(reads).toBe(1);
});

test("a 1.6 route's raw query is the substring after ? cut at #, and its parsed query reads the same values", () => {
	const source = lazyRequestParts({}, "http://localhost/v1/x?q=a%20b&bare&dup=1&dup=2#frag?z=9", "", new ArrayBuffer(0));

	expect(source.parts.rawQuery).toBe("q=a%20b&bare&dup=1&dup=2");
	expect(source.parts.query.get("q")).toBe("a b");
	expect(source.parts.query.get("bare")).toBe("");
	expect(source.parts.query.getAll("dup")).toEqual(["1", "2"]);
});

test("a fragment before any ? leaves a 1.6 route with no query", () => {
	const source = lazyRequestParts({}, "http://localhost/v1/x#frag?q=1", "", new ArrayBuffer(0));

	expect(source.parts.rawQuery).toBe("");
	expect(source.parts.query.get("q")).toBeNull();
});

const originalFromSessionCookie = sessionResolver.fromSessionCookie;

/** The 1.7 slice the compat routes dispatch to, with the real auth and rate-limit middleware mounted as the v1 route files mount them. */
const credentialedInner = new Elysia({ prefix: "/v1" }).use(domainErrorsMiddleware).use(
	new Elysia()
		.use(authMiddleware)
		.use(rateLimitMiddleware)
		.get(
			"/me/profiles/:profileId",
			({ params, user, profile }) => ({ id: params.profileId, userId: user?.id ?? null, profileId: profile?.id ?? null }),
			{ auth: true },
		)
		.get("/me/notifications", () => ({ data: [{ id: "n-1" }], total: 2 }), { auth: true })
		.get("/me/notifications/unread-count", () => ({ count: 2 }), { auth: true })
		.get("/server/capabilities", ({ user }) => ({ capabilities: [] as string[], userId: user?.id ?? null }))
		.get("/me/playlists/default/items/:metadataId", ({ params }) => ({ id: params.metadataId, inDefaultList: false }), { auth: true })
		.post("/me/playlists/default/items", ({ user }) => ({ id: "movie-1", userId: user?.id ?? null }), {
			auth: true,
			rateLimit: routeLimit("compat-default-list-add", 2),
		}),
);

const credentialedApp = new Elysia()
	.use(domainErrorsMiddleware)
	.use(rateLimitMiddleware)
	.use(credentialedInner)
	.use(createLegacyApiRoutes((request) => credentialedInner.handle(request)));

/** Runs `request` `count` times and answers with the statuses in order. */
async function repeatedStatuses(request: () => Promise<Response>, count: number): Promise<number[]> {
	const statuses: number[] = [];
	for (let attempt = 0; attempt < count; attempt++) statuses.push((await request()).status);

	return statuses;
}

const CREDENTIALED_COOKIE = "better-auth.session_token=compat-dispatch-test";

function credentialedRequest(method: string, path: string, body?: unknown): Request {
	const headers = new Headers({ cookie: CREDENTIALED_COOKIE });
	if (body !== undefined) headers.set("content-type", "application/json");

	return new Request(`http://localhost${path}`, { method, headers, body: body === undefined ? null : JSON.stringify(body) });
}

describe("compat dispatch through the real auth and rate-limit middleware", () => {
	const stubs: MethodStub[] = [];
	let sessionResolutions: MethodStub | undefined;

	beforeEach(() => {
		clearRateLimitBuckets();
		invalidateSessionCache();
		stubs.push(stubSignedInSession("user-1"), stubNoProfileSessionLocks());
		sessionResolutions = stubMethod(sessionResolver, "fromSessionCookie", (...args: Parameters<typeof originalFromSessionCookie>) =>
			originalFromSessionCookie(...args),
		);
		stubs.push(sessionResolutions);
	});

	afterEach(() => {
		for (const stub of stubs.splice(0).toReversed()) stub.restore();
		clearRateLimitBuckets();
		invalidateSessionCache();
	});

	test("a compat pass-through request resolves the session once and consumes the global budget once, as its direct route does", async () => {
		const direct = await credentialedApp.handle(credentialedRequest("GET", "/v1/me/profiles/profile-1"));

		expect(direct.status).toBe(200);
		expect(await direct.json()).toEqual({ id: "profile-1", userId: "user-1", profileId: null });
		expect(direct.headers.get("x-ratelimit-limit")).toBe("1000");
		expect(direct.headers.get("x-ratelimit-remaining")).toBe("999");
		expect(sessionResolutions?.calls).toHaveLength(1);

		clearRateLimitBuckets();
		invalidateSessionCache();
		sessionResolutions?.calls.splice(0);

		const compat = await credentialedApp.handle(credentialedRequest("GET", "/v1/profiles/profile-1"));

		expect(compat.status).toBe(200);
		expect(await compat.json()).toEqual({ id: "profile-1", userId: "user-1", profileId: null });
		expect(compat.headers.get("deprecation")).toBe("true");
		expect(compat.headers.get("x-ratelimit-remaining")).toBe("999");
		expect(sessionResolutions?.calls).toHaveLength(1);

		const second = await credentialedApp.handle(credentialedRequest("GET", "/v1/profiles/profile-1"));

		expect(second.headers.get("x-ratelimit-remaining")).toBe("998");
		expect(sessionResolutions?.calls).toHaveLength(2);
	});

	test("a compat reply route answers the target's unread count with one session resolution", async () => {
		const response = await credentialedApp.handle(credentialedRequest("GET", "/v1/notifications/unread-count"));

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ count: 2 });
		expect(response.headers.get("x-ratelimit-remaining")).toBe("999");
		expect(sessionResolutions?.calls).toHaveLength(1);
	});

	test("a compat request without credentials is refused with the direct route's unauthorized code", async () => {
		const compat = await credentialedApp.handle(new Request("http://localhost/v1/profiles/profile-1"));
		const direct = await credentialedApp.handle(new Request("http://localhost/v1/me/profiles/profile-1"));

		expect([compat.status, direct.status]).toEqual([401, 401]);
		expect((await compat.json()).code).toBe("auth.session_invalid");
		expect((await direct.json()).code).toBe("auth.session_invalid");
		expect(sessionResolutions?.calls).toHaveLength(0);
	});

	test("the per-route limit counts a compat request once, as a direct request", async () => {
		const first = await credentialedApp.handle(credentialedRequest("POST", "/v1/me/watchlist", { metadataId: "movie-1" }));
		const second = await credentialedApp.handle(credentialedRequest("POST", "/v1/me/watchlist", { metadataId: "movie-1" }));
		const third = await credentialedApp.handle(credentialedRequest("POST", "/v1/me/watchlist", { metadataId: "movie-1" }));

		expect([first.status, second.status, third.status]).toEqual([200, 200, 429]);
		expect(await first.json()).toEqual({ success: true });
		expect((await third.json()).code).toBe("rate_limit.exceeded");

		clearRateLimitBuckets();

		const directFirst = await credentialedApp.handle(
			credentialedRequest("POST", "/v1/me/playlists/default/items", { metadataId: "movie-1" }),
		);
		const directSecond = await credentialedApp.handle(
			credentialedRequest("POST", "/v1/me/playlists/default/items", { metadataId: "movie-1" }),
		);
		const directThird = await credentialedApp.handle(
			credentialedRequest("POST", "/v1/me/playlists/default/items", { metadataId: "movie-1" }),
		);

		expect([directFirst.status, directSecond.status, directThird.status]).toEqual([200, 200, 429]);
	});

	test("a compat `run` rewrite counts the inner route's per-route limit", async () => {
		const toggle = () => credentialedApp.handle(credentialedRequest("POST", "/v1/me/watchlist/toggle", { metadataId: "movie-1" }));
		const answers: [Response, Response, Response] = [await toggle(), await toggle(), await toggle()];

		expect(answers.map((answer) => answer.status)).toEqual([200, 200, 429]);
		expect(await answers[0].json()).toEqual({ added: true });
		expect((await answers[2].json()).code).toBe("rate_limit.exceeded");
	});

	test("a compat route to a public inner GET stays anonymous for a credentialed caller", async () => {
		const response = await credentialedApp.handle(credentialedRequest("GET", "/v1/capabilities"));

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ capabilities: [], userId: null });
		expect(sessionResolutions?.calls).toHaveLength(1);
	});
});

describe("legacy run route budgets", () => {
	const stubs: MethodStub[] = [];

	beforeEach(() => {
		clearRateLimitBuckets();
		stubs.push(stubSignedInSession("admin-1", "admin"), stubNoProfileSessionLocks());
	});

	afterEach(() => {
		for (const stub of stubs.splice(0).toReversed()) stub.restore();
		clearRateLimitBuckets();
	});

	test("the legacy metadata refresh spends its own budget when the admin peek skips the guard dispatch", async () => {
		stubs.push(stubMethod(metadataRefreshQueueService, "queue", () => Promise.resolve({ operationId: "operation-1" })));
		const request = () => credentialedApp.handle(credentialedRequest("POST", "/v1/admin/refresh-metadata", { metadataId: "movie-1" }));

		expect(await repeatedStatuses(request, 6)).toEqual([202, 202, 202, 202, 202, 429]);
	});

	test("the legacy single-title image refresh keeps its 1.6 budget of ten", async () => {
		stubs.push(stubMethod(metadataService, "refreshImages", () => Promise.resolve({ success: true })));
		const request = () => credentialedApp.handle(credentialedRequest("POST", "/v1/metadata/movie-1/refresh-images", {}));

		expect(await repeatedStatuses(request, 11)).toEqual([200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 429]);
	});

	test("the legacy bulk image refresh keeps its 1.6 budget of thirty", async () => {
		stubs.push(stubMethod(metadataService, "refreshImagesMany", () => Promise.resolve({ results: [] })));
		const request = () => credentialedApp.handle(credentialedRequest("POST", "/v1/metadata/bulk-refresh-images", { ids: ["movie-1"] }));

		expect(await repeatedStatuses(request, 31)).toEqual([...Array.from({ length: 30 }, () => 200), 429]);
	});
});

test("a raw 1.6 upload route leaves the caller's bytes undecoded", () => {
	const rewrite = ACCOUNT_REWRITES.find((entry) => entry.from === "/profiles/:profileId/avatar");
	if (rewrite === undefined) throw new Error("Expected the avatar route in ACCOUNT_REWRITES");
	// Bytes that would parse if decoded: only an unread body leaves `parsedBody` undefined.
	const source = lazyRequestParts(
		{ profileId: "p1" },
		"http://localhost/v1/profiles/p1",
		"",
		new TextEncoder().encode('{"level":1}').buffer,
	);
	const target = rewrite.to(source.parts);

	expect(target.raw).toBe(true);
	expect(source.parsedBody).toBeUndefined();
});
