import { describe, expect, test } from "bun:test";
import { brotliDecompressSync } from "node:zlib";
import Elysia from "elysia";
import { responseCacheMiddleware } from "./response-cache.middleware";

const ETAG_PATTERN = /^"[0-9a-f]+"$/;

function makeApp() {
	return new Elysia()
		.use(responseCacheMiddleware)
		.get("/cached", () => ({ data: "cached" }), { cache: { maxAge: 60, private: true } })
		.get("/public", () => ({ data: "public" }), { cache: { maxAge: 60 } });
}

describe("responseCacheMiddleware", () => {
	test("answers a repeat request from the body cache without running the handler again", async () => {
		let runs = 0;
		const app = new Elysia()
			.use(responseCacheMiddleware)
			.get("/repeat-from-cache", () => ({ run: ++runs }), { cache: { maxAge: 60, private: true } });

		await app.handle(new Request("http://localhost/repeat-from-cache"));
		const second = await app.handle(new Request("http://localhost/repeat-from-cache"));

		expect(runs).toBe(1);
		expect(second.status).toBe(200);
		expect(await second.text()).toBe('{"run":1}');
		expect(second.headers.get("Vary")).toBe("Accept-Encoding, Cookie");
		expect(second.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
	});

	test("a public route varies on Accept-Encoding only", async () => {
		const publicResponse = await makeApp().handle(new Request("http://localhost/public"));

		expect(publicResponse.headers.get("Vary")).toBe("Accept-Encoding");
	});

	test("a cache hit carries the same Cache-Control, Vary and ETag as the miss", async () => {
		const app = new Elysia().use(responseCacheMiddleware).get("/headers", () => ({ data: "headers" }), {
			cache: { maxAge: 60, private: true },
		});
		const miss = await app.handle(new Request("http://localhost/headers"));
		const hit = await app.handle(new Request("http://localhost/headers"));

		const expectedHeaders = {
			"Cache-Control": "private, max-age=60",
			Vary: "Accept-Encoding, Cookie",
			ETag: '"d6afcbd8ff7a55df"',
		};
		expect(Object.fromEntries(Object.keys(expectedHeaders).map((name) => [name, miss.headers.get(name)]))).toEqual(expectedHeaders);
		expect(Object.fromEntries(Object.keys(expectedHeaders).map((name) => [name, hit.headers.get(name)]))).toEqual(expectedHeaders);
	});

	test("serves a unicode body byte-identical from the cache with the same etag, compressed variant and 304", async () => {
		const overview = "zażółć gęślą jaźń — ".repeat(100);
		const expectedBody = `{"title":"Łódź — śląskie przygody 漢字 🎬","overview":"${overview}","run":1}`;
		let runs = 0;
		const app = new Elysia()
			.use(responseCacheMiddleware)
			.get("/unicode-cached", () => ({ title: "Łódź — śląskie przygody 漢字 🎬", overview, run: ++runs }), { cache: { maxAge: 60 } });

		const miss = await app.handle(new Request("http://localhost/unicode-cached"));
		const missBytes = new Uint8Array(await miss.arrayBuffer());
		const etag = miss.headers.get("ETag");

		expect(etag).toBe('"fb49c57c49356a9a"');
		expect(missBytes).toEqual(new TextEncoder().encode(expectedBody));

		const hit = await app.handle(new Request("http://localhost/unicode-cached"));
		expect(new Uint8Array(await hit.arrayBuffer())).toEqual(missBytes);
		expect(hit.headers.get("ETag")).toBe(etag);

		const compressed = await app.handle(new Request("http://localhost/unicode-cached", { headers: { "accept-encoding": "br" } }));
		expect(compressed.headers.get("Content-Encoding")).toBe("br");
		expect(compressed.headers.get("ETag")).toBe(etag);
		expect(brotliDecompressSync(new Uint8Array(await compressed.arrayBuffer())).toString("utf-8")).toBe(expectedBody);

		const revalidated = await app.handle(new Request("http://localhost/unicode-cached", { headers: { "if-none-match": etag as string } }));
		expect(revalidated.status).toBe(304);
		expect(revalidated.headers.get("ETag")).toBe(etag);
		expect(runs).toBe(1);
	});

	test("answers 304 when the validator matches the served ETag", async () => {
		const app = makeApp();
		const first = await app.handle(new Request("http://localhost/cached"));
		const etag = first.headers.get("ETag") as string;
		expect(etag).toMatch(ETAG_PATTERN);

		const response = await app.handle(new Request("http://localhost/cached", { headers: { "if-none-match": etag } }));

		expect(response.status).toBe(304);
	});

	test("keeps a switched profile's saved progress out of the previous profile's cached body", async () => {
		let runs = 0;
		const app = new Elysia()
			.use(responseCacheMiddleware)
			.derive(({ request }) => ({ profile: { id: request.headers.get("x-profile-id") ?? "" } }))
			.get(
				"/me/playback-progress/title",
				({ profile }) => ({ profileId: profile.id, position: profile.id === "profile-a" ? 1080 : 0, run: ++runs }),
				{ cache: { maxAge: 60, private: true } },
			);
		// One session cookie, two resolved profiles — the cookie alone cannot separate them.
		const requestFor = (profileId: string) =>
			new Request("http://localhost/me/playback-progress/title", { headers: { cookie: "session=abc", "x-profile-id": profileId } });

		expect(await (await app.handle(requestFor("profile-a"))).json()).toEqual({ profileId: "profile-a", position: 1080, run: 1 });
		expect(await (await app.handle(requestFor("profile-b"))).json()).toEqual({ profileId: "profile-b", position: 0, run: 2 });
		expect(await (await app.handle(requestFor("profile-a"))).json()).toEqual({ profileId: "profile-a", position: 1080, run: 1 });
	});

	test("keeps different API keys apart in the shared body cache", async () => {
		const app = new Elysia().use(responseCacheMiddleware).get("/identity", ({ request }) => ({ key: request.headers.get("x-api-key") }), {
			cache: { maxAge: 60, private: true },
		});

		const first = await app.handle(new Request("http://localhost/identity", { headers: { "x-api-key": "rv_key-a" } }));
		const second = await app.handle(new Request("http://localhost/identity", { headers: { "x-api-key": "rv_key-b" } }));

		expect(await first.json()).toEqual({ key: "rv_key-a" });
		expect(await second.json()).toEqual({ key: "rv_key-b" });
	});
});

describe("responseCacheMiddleware anonymous and rebuilt responses", () => {
	test("serves a public cached route to an anonymous request from the body cache", async () => {
		let runs = 0;
		const app = new Elysia()
			.derive({ as: "global" }, () => ({ user: null }))
			.use(responseCacheMiddleware)
			.get("/anonymous-public", () => ({ run: ++runs }), { cache: { maxAge: 60 } });

		const first = await app.handle(new Request("http://localhost/anonymous-public"));
		const second = await app.handle(new Request("http://localhost/anonymous-public"));

		expect(await first.json()).toEqual({ run: 1 });
		expect(await second.json()).toEqual({ run: 1 });
	});

	test("a revoked session reads through a private cache instead of receiving the cached body", async () => {
		let runs = 0;
		let revoked = false;
		const app = new Elysia()
			.derive({ as: "global" }, () => ({ user: revoked ? null : { id: "user-1" } }))
			.use(responseCacheMiddleware)
			.get("/private-revoked", () => ({ run: ++runs }), { cache: { maxAge: 60, private: true } });
		const request = () => new Request("http://localhost/private-revoked", { headers: { cookie: "session=abc" } });

		const first = await app.handle(request());
		revoked = true;
		const second = await app.handle(request());

		expect(await first.json()).toEqual({ run: 1 });
		expect(await second.json()).toEqual({ run: 2 });
	});

	test("a cached GET returning status(200, body) stores the body, not the status wrapper", async () => {
		const app = new Elysia()
			.use(responseCacheMiddleware)
			.get("/explicit-status", ({ status }) => status(200, { data: "explicit" }), { cache: { maxAge: 60 } });

		const first = await app.handle(new Request("http://localhost/explicit-status"));
		const second = await app.handle(new Request("http://localhost/explicit-status"));

		expect(await first.json()).toEqual({ data: "explicit" });
		expect(await second.json()).toEqual({ data: "explicit" });
		expect(second.headers.get("ETag")).toMatch(ETAG_PATTERN);
	});

	test("keeps Origin in Vary when a cached body is rebuilt", async () => {
		const app = new Elysia()
			.onBeforeHandle(({ set }) => {
				set.headers.vary = "Origin";
			})
			.use(responseCacheMiddleware)
			.get("/cors-cached", () => ({ data: "cors" }), { cache: { maxAge: 60 } });

		const miss = await app.handle(new Request("http://localhost/cors-cached"));
		const hit = await app.handle(new Request("http://localhost/cors-cached"));

		expect(miss.headers.get("Vary")).toBe("Origin, Accept-Encoding");
		expect(hit.headers.get("Vary")).toBe("Origin, Accept-Encoding");
	});

	test("hands the handler the Vary fields for a Response it builds itself", async () => {
		const app = new Elysia()
			.onBeforeHandle(({ set }) => {
				set.headers.vary = "Origin";
			})
			.use(responseCacheMiddleware)
			.get("/handler-response", ({ set }) => new Response("bytes", { headers: { vary: String(set.headers.vary) } }), {
				cache: { maxAge: 60, private: true },
			});

		const response = await app.handle(new Request("http://localhost/handler-response"));

		expect(response.headers.get("Vary")).toBe("Origin, Accept-Encoding, Cookie");
	});
});
