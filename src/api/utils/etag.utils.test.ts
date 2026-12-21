import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

import { getCachedResponseBody, invalidateProfileResponseBodies, invalidateResponseBodies } from "@/utils/cache/response-body.cache";
import { requestIdentityKey } from "@/utils/http/http.utils";

import { checkPropertyAsync, custom } from "../../../tests/helpers/property.helper";
import { buildJsonResponse, withEtagResponse } from "./etag.utils";

const etagPattern = /^"[0-9a-f]+"$/;

function makeRequest(headers: Record<string, string> = {}): Request {
	return new Request("http://localhost/v1/example", { headers });
}

const setHeaders = (): { headers: Record<string, unknown> } => ({ headers: {} });

// The body cache is process-wide, so every test starts and ends with it empty.
beforeEach(() => {
	invalidateResponseBodies();
});

afterEach(() => {
	invalidateResponseBodies();
});

describe("withEtagResponse", () => {
	test("returns 200 JSON with etag, Vary and private no-cache headers", async () => {
		const set = setHeaders();
		const response = await withEtagResponse(makeRequest(), set, () => Promise.resolve({ hello: "world" }));

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
		expect(response.headers.get("Vary")).toBe("Accept-Encoding, Cookie");
		expect(response.headers.get("Cache-Control")).toBe("private, no-cache");
		expect(response.headers.get("ETag")).toMatch(etagPattern);
		expect(set.headers.vary).toBe("Accept-Encoding, Cookie");
		expect(set.headers["Cache-Control"]).toBe("private, no-cache");
		expect(set.headers.ETag).toMatch(etagPattern);
		expect(await response.text()).toBe('{"hello":"world"}');
	});

	test("answers 304 with an empty body when If-None-Match matches the current payload", async () => {
		const set = setHeaders();
		const first = await withEtagResponse(makeRequest(), set, () => Promise.resolve({ a: 1 }));
		const etag = first.headers.get("ETag") as string;

		const second = await withEtagResponse(makeRequest({ "if-none-match": etag }), setHeaders(), () => Promise.resolve({ a: 1 }));

		expect(second.status).toBe(304);
		expect(second.headers.get("ETag")).toBe(etag);
	});

	test("an etag is the hash of the serialized JSON body, so different payloads get different etags", async () => {
		const etagOf = async (payload: object) =>
			(await withEtagResponse(makeRequest(), setHeaders(), () => Promise.resolve(payload))).headers.get("ETag");

		expect(await etagOf({ a: 1 })).toBe('"84eba45ffd5bfb32"');
		expect(await etagOf({ a: 2 })).toBe('"a48bd8e2991579a0"');
	});

	test("serves repeat requests from the body cache without running the loader", async () => {
		let run = 0;
		const options = { profileId: "profile-1" };

		await withEtagResponse(makeRequest(), setHeaders(), () => Promise.resolve({ run: ++run }), options);
		// Even though the producer would now return fresh data, the cached body is served.
		const second = await withEtagResponse(makeRequest(), setHeaders(), () => Promise.resolve({ run: ++run }), options);

		expect(second.status).toBe(200);
		expect(await second.text()).toBe('{"run":1}');
		// The loader is lazy: a cache hit must not run the aggregation at all.
		expect(run).toBe(1);
	});

	test("compressed responses carry Content-Encoding for large payloads", async () => {
		const bigPayload = { text: "reelvault".repeat(400) };
		const response = await withEtagResponse(makeRequest({ "accept-encoding": "br" }), setHeaders(), () => Promise.resolve(bigPayload));

		expect(response.headers.get("Content-Encoding")).toBe("br");
		expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
	});

	test("a zstd-only client gets a zstd body that round-trips", async () => {
		const bigPayload = { text: "reelvault".repeat(400) };
		const response = await withEtagResponse(makeRequest({ "accept-encoding": "zstd" }), setHeaders(), () => Promise.resolve(bigPayload));

		expect(response.headers.get("Content-Encoding")).toBe("zstd");
		const body = Bun.zstdDecompressSync(new Uint8Array(await response.arrayBuffer())).toString("utf-8");
		expect(JSON.parse(body)).toEqual(bigPayload);
	});

	test("a browser offering br, gzip and zstd gets gzip below the fast-gzip ceiling and zstd above it", async () => {
		const small = await withEtagResponse(makeRequest({ "accept-encoding": "gzip, deflate, br, zstd" }), setHeaders(), () =>
			Promise.resolve({ text: "reelvault".repeat(400) }),
		);
		const large = await withEtagResponse(makeRequest({ "accept-encoding": "gzip, deflate, br, zstd" }), setHeaders(), () =>
			Promise.resolve({ text: "reelvault".repeat(15_000) }),
		);

		expect(small.headers.get("Content-Encoding")).toBe("gzip");
		expect(large.headers.get("Content-Encoding")).toBe("zstd");
	});

	test("a browser offering br and gzip gets gzip below the fast-gzip ceiling", async () => {
		const text = "reelvault".repeat(400);
		const response = await withEtagResponse(makeRequest({ "accept-encoding": "gzip, deflate, br" }), setHeaders(), () =>
			Promise.resolve({ text }),
		);

		expect(response.headers.get("Content-Encoding")).toBe("gzip");
		const body = gunzipSync(new Uint8Array(await response.arrayBuffer())).toString("utf-8");
		expect(body).toBe(`{"text":"${text}"}`);
	});

	test("keeps Origin in Vary when the response is built", async () => {
		const set: { headers: Record<string, unknown> } = { headers: { vary: "Origin" } };
		const response = await withEtagResponse(makeRequest(), set, () => Promise.resolve({ hello: "world" }));

		expect(response.headers.get("Vary")).toBe("Origin, Accept-Encoding, Cookie");
		expect(set.headers.vary).toBe("Origin, Accept-Encoding, Cookie");
	});
});

describe("buildJsonResponse prebuilt responses", () => {
	test("serves each Vary variant from the shared memo with its own Vary value", async () => {
		const prebuiltResponses = new Map<string, Response>();
		const build = (vary: string) =>
			buildJsonResponse({
				body: '{"hello":"world"}',
				etag: '"abc123"',
				cacheControl: "private, no-cache",
				vary,
				acceptEncoding: "",
				ifNoneMatch: null,
				prebuiltResponses,
			});

		const origin = await build("Origin, Accept-Encoding, Cookie");
		const plain = await build("Accept-Encoding, Cookie");
		const originAgain = await build("Origin, Accept-Encoding, Cookie");

		expect(origin.headers.get("Vary")).toBe("Origin, Accept-Encoding, Cookie");
		expect(plain.headers.get("Vary")).toBe("Accept-Encoding, Cookie");
		expect(originAgain.headers.get("Vary")).toBe("Origin, Accept-Encoding, Cookie");
		expect(originAgain.headers.get("ETag")).toBe('"abc123"');
		expect(await plain.text()).toBe('{"hello":"world"}');
	});

	test("a compressed response sharing the memo leaves a following identity response without Content-Encoding", async () => {
		const prebuiltResponses = new Map<string, Response>();
		const encoded = new Map<string, Uint8Array<ArrayBuffer>>();
		const gzipOptions = {
			body: JSON.stringify({ text: "reelvault".repeat(400) }),
			etag: '"abc123"',
			cacheControl: "private, no-cache",
			vary: "Accept-Encoding, Cookie",
			acceptEncoding: "gzip",
			ifNoneMatch: null,
			encoded,
			prebuiltResponses,
		};

		// First build compresses (async branch); the repeat serves the memoized
		// Response (cached branch). Neither may leak Content-Encoding into the
		// identity variant built below from the same memo.
		const compressed = await buildJsonResponse(gzipOptions);
		compressed.headers.set("ETag", '"hacked"');
		const compressedAgain = await buildJsonResponse(gzipOptions);

		const identity = await buildJsonResponse({
			body: '{"hello":"world"}',
			etag: '"abc123"',
			cacheControl: "private, no-cache",
			vary: "Accept-Encoding, Cookie",
			acceptEncoding: "",
			ifNoneMatch: null,
			prebuiltResponses,
		});

		expect(compressed.headers.get("Content-Encoding")).toBe("gzip");
		expect(compressedAgain.headers.get("Content-Encoding")).toBe("gzip");
		expect(compressedAgain.headers.get("ETag")).toBe('"abc123"');
		expect(identity.headers.get("Content-Encoding")).toBeNull();
		expect(identity.headers.get("ETag")).toBe('"abc123"');
		expect(await identity.text()).toBe('{"hello":"world"}');
	});

	test("answers 304 from the prebuilt memo with the literal validator headers and no body", async () => {
		const response = await buildJsonResponse({
			body: '{"hello":"world"}',
			etag: '"abc123"',
			cacheControl: "private, no-cache",
			vary: "Accept-Encoding, Cookie",
			acceptEncoding: "",
			ifNoneMatch: '"abc123"',
			prebuiltResponses: new Map<string, Response>(),
		});

		expect(response.status).toBe(304);
		expect(response.headers.get("ETag")).toBe('"abc123"');
		expect(response.headers.get("Vary")).toBe("Accept-Encoding, Cookie");
		expect(response.headers.get("Cache-Control")).toBe("private, no-cache");
		expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
		expect(await response.text()).toBe("");
	});
});

describe("buildJsonResponse memoized Response", () => {
	test("a repeat build clones the memoized Response instead of constructing a new one", async () => {
		const prebuiltResponses = new Map<string, Response>();
		const options = {
			body: '{"hello":"world"}',
			etag: '"abc123"',
			cacheControl: "private, no-cache",
			vary: "Accept-Encoding, Cookie",
			acceptEncoding: "",
			ifNoneMatch: null,
			prebuiltResponses,
		};

		const first = await buildJsonResponse(options);
		const second = await buildJsonResponse(options);
		const memoized = [...prebuiltResponses.values()][0];

		expect(prebuiltResponses.size).toBe(1);
		if (!memoized) throw new Error("the first build must memoize its Response");
		// The memo holds the pristine instance; every served response is a clone of it.
		expect(second).not.toBe(memoized);
		expect(second.headers).not.toBe(memoized.headers);
		expect(await first.text()).toBe('{"hello":"world"}');
		expect(await second.text()).toBe('{"hello":"world"}');
	});

	test("consuming one response leaves the memoized variant readable for the next hit", async () => {
		const prebuiltResponses = new Map<string, Response>();
		const build = () =>
			buildJsonResponse({
				body: "payload",
				etag: '"abc123"',
				cacheControl: "private, no-cache",
				vary: "Accept-Encoding, Cookie",
				acceptEncoding: "",
				ifNoneMatch: null,
				prebuiltResponses,
			});

		const first = await build();
		expect(await first.text()).toBe("payload");
		const second = await build();
		expect(await second.text()).toBe("payload");
	});

	test("memoizes one response per negotiated encoding", async () => {
		const prebuiltResponses = new Map<string, Response>();
		const text = "reelvault".repeat(400);
		const build = (acceptEncoding: string) =>
			buildJsonResponse({
				body: JSON.stringify({ text }),
				etag: '"abc123"',
				cacheControl: "private, no-cache",
				vary: "Accept-Encoding, Cookie",
				acceptEncoding,
				ifNoneMatch: null,
				prebuiltResponses,
			});

		const gzip = await build("gzip");
		const br = await build("br");

		expect(prebuiltResponses.size).toBe(2);
		expect(gzip.headers.get("Content-Encoding")).toBe("gzip");
		expect(br.headers.get("Content-Encoding")).toBe("br");
		expect(JSON.parse(gunzipSync(new Uint8Array(await gzip.arrayBuffer())).toString())).toEqual({ text });
	});

	test("memoizes a 304 separately from the 200 of the same Vary", async () => {
		const prebuiltResponses = new Map<string, Response>();
		const options = {
			body: '{"hello":"world"}',
			etag: '"abc123"',
			cacheControl: "private, no-cache",
			vary: "Accept-Encoding, Cookie",
			acceptEncoding: "",
			ifNoneMatch: null,
			prebuiltResponses,
		};

		const ok = await buildJsonResponse(options);
		const notModified = await buildJsonResponse({ ...options, ifNoneMatch: '"abc123"' });

		expect(prebuiltResponses.size).toBe(2);
		expect(ok.status).toBe(200);
		expect(notModified.status).toBe(304);
		expect(await notModified.text()).toBe("");
	});
});

describe("withEtagResponse body cache", () => {
	test("cache hit keeps serving the compressed encoding for repeat requests", async () => {
		let run = 0;
		const payload = () => ({ text: "reelvault".repeat(400), run: ++run });
		const options = { profileId: "profile-1" };

		await withEtagResponse(makeRequest({ "accept-encoding": "br" }), setHeaders(), () => Promise.resolve(payload()), options);
		const second = await withEtagResponse(
			makeRequest({ "accept-encoding": "br" }),
			setHeaders(),
			() => Promise.resolve(payload()),
			options,
		);

		expect(run).toBe(1);
		expect(second.headers.get("Content-Encoding")).toBe("br");
		expect(second.headers.get("ETag")).toMatch(etagPattern);

		const secondBody = brotliDecompressSync(new Uint8Array(await second.arrayBuffer()));
		expect(JSON.parse(secondBody.toString())).toEqual({ text: "reelvault".repeat(400), run: 1 });
	});

	test("cached zstd variants are reused on repeat requests", async () => {
		let run = 0;
		const payload = () => ({ text: "reelvault".repeat(400), run: ++run });
		const options = { profileId: "profile-zstd" };

		const first = await withEtagResponse(
			makeRequest({ "accept-encoding": "zstd" }),
			setHeaders(),
			() => Promise.resolve(payload()),
			options,
		);
		const second = await withEtagResponse(
			makeRequest({ "accept-encoding": "zstd" }),
			setHeaders(),
			() => Promise.resolve(payload()),
			options,
		);

		expect(run).toBe(1);
		expect(first.headers.get("Content-Encoding")).toBe("zstd");
		expect(second.headers.get("Content-Encoding")).toBe("zstd");
		const body = Bun.zstdDecompressSync(new Uint8Array(await second.arrayBuffer())).toString("utf-8");
		expect(JSON.parse(body)).toEqual({ text: "reelvault".repeat(400), run: 1 });
	});

	test("304 revalidation answers from the cache without running the loader", async () => {
		let run = 0;
		const options = { profileId: "profile-1" };

		const first = await withEtagResponse(makeRequest(), setHeaders(), () => Promise.resolve({ run: ++run }), options);
		const etag = first.headers.get("ETag") as string;
		const second = await withEtagResponse(
			makeRequest({ "if-none-match": etag }),
			setHeaders(),
			() => Promise.resolve({ run: ++run }),
			options,
		);

		expect(run).toBe(1);
		expect(second.status).toBe(304);
		expect(second.headers.get("ETag")).toBe(etag);
	});

	test("per-profile invalidation drops the cached aggregation for that profile only", async () => {
		let run = 0;
		const scoped = { profileId: "profile-1" };
		const other = { profileId: "profile-2" };

		await withEtagResponse(makeRequest(), setHeaders(), () => Promise.resolve({ run: ++run }), scoped);
		await withEtagResponse(makeRequest(), setHeaders(), () => Promise.resolve({ run: ++run }), other);

		invalidateProfileResponseBodies("profile-1");

		const invalidated = await withEtagResponse(makeRequest(), setHeaders(), () => Promise.resolve({ run: ++run }), scoped);
		const untouched = await withEtagResponse(makeRequest(), setHeaders(), () => Promise.resolve({ run: ++run }), other);

		expect(JSON.parse(await invalidated.text())).toEqual({ run: 3 });
		expect(JSON.parse(await untouched.text())).toEqual({ run: 2 });
	});

	test("oversized payloads are served but not cached", async () => {
		let run = 0;
		const options = { profileId: "profile-1" };

		const first = await withEtagResponse(
			makeRequest(),
			setHeaders(),
			() => Promise.resolve({ text: "x".repeat(600_000), run: ++run }),
			options,
		);
		const second = await withEtagResponse(
			makeRequest(),
			setHeaders(),
			() => Promise.resolve({ text: "x".repeat(600_000), run: ++run }),
			options,
		);

		expect(first.status).toBe(200);
		expect(second.status).toBe(200);
		// Not cached: the second call had to run the loader again.
		expect(run).toBe(2);
	});
});

describe("withEtagResponse compressible cacheable misses", () => {
	test.each([{ encoding: "gzip" }, { encoding: "br" }, { encoding: "zstd" }] as const)(
		"encodes the miss body exactly once and serves the stored bytes ($encoding)",
		async ({ encoding }) => {
			const text = "reelvault".repeat(400);
			const expectedBody = `{"text":"${text}"}`;
			const decompressors = {
				gzip: (bytes: Uint8Array) => gunzipSync(bytes).toString("utf-8"),
				br: (bytes: Uint8Array) => brotliDecompressSync(bytes).toString("utf-8"),
				zstd: (bytes: Uint8Array) => Bun.zstdDecompressSync(bytes).toString("utf-8"),
			} as const;
			const options = { profileId: "profile-encode-once" };
			const request = makeRequest({ "accept-encoding": encoding });
			const key = requestIdentityKey(request, options);

			// The encode itself is the invariant here (a second UTF-8 encode of the
			// same string on every compressible miss); the response outcome below
			// pins what the single encode must still produce.
			const fromSpy = spyOn(Buffer, "from");
			try {
				const response = await withEtagResponse(request, setHeaders(), () => Promise.resolve({ text }), options);
				// Every string-input Buffer.from on this path is a UTF-8 encode of the body.
				const utf8Encodes = fromSpy.mock.calls.filter(([input]) => typeof input === "string").length;

				expect(utf8Encodes).toBe(1);
				expect(response.status).toBe(200);
				expect(response.headers.get("Content-Encoding")).toBe(encoding);
				expect(response.headers.get("ETag")).toBe('"4b45cdfad0815519"');
				expect(decompressors[encoding](new Uint8Array(await response.arrayBuffer()))).toBe(expectedBody);
				expect(getCachedResponseBody(key)?.body).toEqual(new TextEncoder().encode(expectedBody));
			} finally {
				fromSpy.mockRestore();
			}
		},
	);
});

test("a unicode body round-trips byte-identical from the cache with the same etag and variants, and still answers 304", async () => {
	const text = "zażółć gęślą jaźń — ".repeat(100);
	const expectedBody = `{"title":"Łódź — śląskie przygody 漢字 🎬","text":"${text}","run":1}`;
	const options = { profileId: "profile-unicode" };
	let run = 0;
	const load = () => Promise.resolve({ title: "Łódź — śląskie przygody 漢字 🎬", text, run: ++run });

	const miss = await withEtagResponse(makeRequest(), setHeaders(), load, options);
	const etag = miss.headers.get("ETag");

	expect(etag).toBe('"875b448464a1285f"');
	expect(new Uint8Array(await miss.arrayBuffer())).toEqual(new TextEncoder().encode(expectedBody));

	const decoders = {
		gzip: (bytes: Uint8Array) => gunzipSync(bytes).toString("utf-8"),
		br: (bytes: Uint8Array) => brotliDecompressSync(bytes).toString("utf-8"),
		zstd: (bytes: Uint8Array) => Bun.zstdDecompressSync(bytes).toString("utf-8"),
	} as const;
	for (const encoding of ["gzip", "br", "zstd"] as const) {
		const first = await withEtagResponse(makeRequest({ "accept-encoding": encoding }), setHeaders(), load, options);
		const second = await withEtagResponse(makeRequest({ "accept-encoding": encoding }), setHeaders(), load, options);
		const firstBytes = new Uint8Array(await first.arrayBuffer());
		const secondBytes = new Uint8Array(await second.arrayBuffer());

		expect(first.headers.get("Content-Encoding")).toBe(encoding);
		expect(first.headers.get("ETag")).toBe(etag);
		expect(decoders[encoding](firstBytes)).toBe(expectedBody);
		expect(secondBytes).toEqual(firstBytes);
	}

	const revalidated = await withEtagResponse(makeRequest({ "if-none-match": etag as string }), setHeaders(), load, options);
	expect(revalidated.status).toBe(304);
	expect(revalidated.headers.get("ETag")).toBe(etag);
	expect((await revalidated.arrayBuffer()).byteLength).toBe(0);
	// Every response after the miss came from the cached bytes; the loader never ran again.
	expect(run).toBe(1);
});

test("a cached aggregation body is never served to a request with another credential", async () => {
	const CREDENTIALS = ["cookie", "authorization", "apiKey"] as const;

	await checkPropertyAsync(
		custom((random) => {
			const value = () => ["", "alpha", "beta", "gamma"][Math.floor(random() * 4)] ?? "";
			const base = { cookie: value(), authorization: value(), apiKey: value(), profile: `profile-${Math.floor(random() * 3)}` };
			const changed = CREDENTIALS[Math.floor(random() * CREDENTIALS.length)] ?? "cookie";
			let replacement = value();
			if (replacement === base[changed]) replacement = `${replacement}-other`;

			return { first: base, second: { ...base, [changed]: replacement } };
		}),
		async ({ first, second }) => {
			const call = async (credentials: typeof first, payload: string) => {
				let loads = 0;
				const request = new Request("http://localhost/v1/cached", {
					headers: {
						cookie: credentials.cookie,
						authorization: credentials.authorization,
						"x-api-key": credentials.apiKey,
						"x-profile-id": credentials.profile,
					},
				});
				const response = await withEtagResponse(
					request,
					setHeaders(),
					() => {
						loads++;
						return Promise.resolve({ payload });
					},
					{ profileId: credentials.profile },
				);

				return { body: await response.text(), loads };
			};

			invalidateResponseBodies();
			const firstRun = await call(first, "first-payload");
			const secondRun = await call(second, "second-payload");
			const repeatFirst = await call(first, "ignored-payload");

			expect(firstRun).toEqual({ body: '{"payload":"first-payload"}', loads: 1 });
			expect(secondRun).toEqual({ body: '{"payload":"second-payload"}', loads: 1 });
			expect(repeatFirst).toEqual({ body: '{"payload":"first-payload"}', loads: 0 });
		},
		{ runs: 100, seed: 0x45544147 },
	);
});
