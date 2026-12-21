import { describe, expect, test } from "bun:test";
import { brotliDecompressSync } from "node:zlib";

import { Elysia } from "elysia";

import { responseCacheMiddleware } from "./response-cache.middleware";

const ETAG_PATTERN = /^"[0-9a-f]+"$/;

// {"data":"","run":N} framing is 19 bytes for a single-digit N.
const asciiPad = (byteLength: number) => "a".repeat(byteLength - 19);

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
			"Cache-Control": "private, no-cache",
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

describe("responseCacheMiddleware size cap boundary", () => {
	test("stores a body exactly at the cache cap and answers the repeat from the cache", async () => {
		let runs = 0;
		const app = new Elysia()
			.use(responseCacheMiddleware)
			.get("/at-cap", () => ({ data: asciiPad(512 * 1024), run: ++runs }), { cache: { maxAge: 60 } });

		const miss = await app.handle(new Request("http://localhost/at-cap"));
		const missBytes = new Uint8Array(await miss.arrayBuffer());
		const hit = await app.handle(new Request("http://localhost/at-cap"));

		expect(miss.headers.get("ETag")).toBe('"2ba75c4a3cbb285"');
		expect(missBytes.byteLength).toBe(524288);
		expect(new Uint8Array(await hit.arrayBuffer())).toEqual(missBytes);
		expect(hit.headers.get("ETag")).toBe('"2ba75c4a3cbb285"');
		expect(runs).toBe(1);
	});

	test("does not store a body one byte over the cap", async () => {
		let runs = 0;
		const app = new Elysia()
			.use(responseCacheMiddleware)
			.get("/cap-plus-one", () => ({ data: asciiPad(512 * 1024 + 1), run: ++runs }), { cache: { maxAge: 60 } });

		const first = await app.handle(new Request("http://localhost/cap-plus-one"));
		const second = await app.handle(new Request("http://localhost/cap-plus-one"));

		expect(first.headers.get("ETag")).toBe('"96a3983a130f1300"');
		expect((await first.arrayBuffer()).byteLength).toBe(524289);
		expect(second.headers.get("ETag")).toBe('"d72cf7164a3c13be"');
		expect((await second.arrayBuffer()).byteLength).toBe(524289);
		expect(runs).toBe(2);
	});

	test("stores a multi-byte body whose UTF-8 length is exactly the cap", async () => {
		// ł is 2 UTF-8 bytes: 262134 ł + 1 ASCII + 19 framing bytes = 524288 bytes.
		let runs = 0;
		const app = new Elysia()
			.use(responseCacheMiddleware)
			.get("/unicode-at-cap", () => ({ data: `${"ł".repeat(262134)}a`, run: ++runs }), { cache: { maxAge: 60 } });

		const miss = await app.handle(new Request("http://localhost/unicode-at-cap"));
		const hit = await app.handle(new Request("http://localhost/unicode-at-cap"));

		expect(miss.headers.get("ETag")).toBe('"3cd358a07a4465e6"');
		expect((await miss.arrayBuffer()).byteLength).toBe(524288);
		expect(hit.headers.get("ETag")).toBe('"3cd358a07a4465e6"');
		expect(runs).toBe(1);
	});
});

describe("responseCacheMiddleware oversized bodies", () => {
	test("does not store a multi-byte body one UTF-8 byte over the cap even though its string length fits", async () => {
		// 524289 UTF-8 bytes in 262155 code units: a length-based check would wrongly store it.
		let runs = 0;
		const app = new Elysia()
			.use(responseCacheMiddleware)
			.get("/unicode-cap-plus-one", () => ({ data: `${"ł".repeat(262134)}aa`, run: ++runs }), { cache: { maxAge: 60 } });

		const first = await app.handle(new Request("http://localhost/unicode-cap-plus-one"));
		const second = await app.handle(new Request("http://localhost/unicode-cap-plus-one"));

		expect(first.headers.get("ETag")).toBe('"3884766bf2754983"');
		expect((await first.arrayBuffer()).byteLength).toBe(524289);
		expect(second.headers.get("ETag")).toBe('"2af891667df5e68a"');
		expect(runs).toBe(2);
	});

	test("serves an oversized body byte-identical plain and brotli-compressed without storing it", async () => {
		let runs = 0;
		const app = new Elysia()
			.use(responseCacheMiddleware)
			.get("/oversized", () => ({ data: asciiPad(600 * 1024), run: ++runs }), { cache: { maxAge: 60 } });

		const plain = await app.handle(new Request("http://localhost/oversized"));
		const compressed = await app.handle(new Request("http://localhost/oversized", { headers: { "accept-encoding": "br" } }));

		expect(plain.headers.get("ETag")).toBe('"8c88a80890554a08"');
		expect((await plain.arrayBuffer()).byteLength).toBe(614400);
		expect(compressed.headers.get("Content-Encoding")).toBe("br");
		expect(compressed.headers.get("ETag")).toBe('"3a734832a536a92c"');
		expect(brotliDecompressSync(new Uint8Array(await compressed.arrayBuffer())).toString("utf-8")).toBe(
			`{"data":"${"a".repeat(600 * 1024 - 19)}","run":2}`,
		);
		expect(runs).toBe(2);
	});

	test("answers 304 to a matching validator on an oversized body it never stored", async () => {
		let runs = 0;
		const app = new Elysia().use(responseCacheMiddleware).get(
			"/oversized-etag",
			() => {
				runs++;
				return { data: "a".repeat(600 * 1024 - 11) };
			},
			{ cache: { maxAge: 60 } },
		);

		const first = await app.handle(new Request("http://localhost/oversized-etag"));
		const revalidated = await app.handle(
			new Request("http://localhost/oversized-etag", { headers: { "if-none-match": '"7f6bd91728a99d66"' } }),
		);

		expect(first.headers.get("ETag")).toBe('"7f6bd91728a99d66"');
		expect(revalidated.status).toBe(304);
		expect(revalidated.headers.get("ETag")).toBe('"7f6bd91728a99d66"');
		expect(runs).toBe(2);
	});

	test("answers HEAD from the warm cache with the GET representation's headers", async () => {
		const cachedBody = '{"data":"head","run":1}';
		let runs = 0;
		const app = new Elysia()
			.use(responseCacheMiddleware)
			.get("/head-cached", () => ({ data: "head", run: ++runs }), { cache: { maxAge: 60 } });

		const get = await app.handle(new Request("http://localhost/head-cached"));
		const head = await app.handle(new Request("http://localhost/head-cached", { method: "HEAD" }));

		expect(head.status).toBe(200);
		expect(head.headers.get("ETag")).toBe(get.headers.get("ETag"));
		expect(head.headers.get("Cache-Control")).toBe("public, max-age=60");
		expect(head.headers.get("Vary")).toBe("Accept-Encoding");
		expect(head.headers.get("Content-Length")).toBe(String(Buffer.byteLength(cachedBody)));
		expect(runs).toBe(1);
	});

	test("answers 304 to a HEAD carrying the cached validator", async () => {
		const app = makeApp();
		const first = await app.handle(new Request("http://localhost/cached"));
		const etag = first.headers.get("ETag") as string;

		const response = await app.handle(new Request("http://localhost/cached", { method: "HEAD", headers: { "if-none-match": etag } }));

		expect(response.status).toBe(304);
		expect(response.headers.get("ETag")).toBe(etag);
	});

	test("a HEAD miss carries the same validators a GET would", async () => {
		const app = new Elysia().use(responseCacheMiddleware).get("/head-miss", () => ({ data: "miss" }), { cache: { maxAge: 60 } });

		const head = await app.handle(new Request("http://localhost/head-miss", { method: "HEAD" }));

		expect(head.status).toBe(200);
		expect(head.headers.get("ETag")).toMatch(ETAG_PATTERN);
		expect(head.headers.get("Cache-Control")).toBe("public, max-age=60");
		expect(head.headers.get("Vary")).toBe("Accept-Encoding");
	});
});
