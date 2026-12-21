import { expect, test } from "bun:test";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";

import { Elysia } from "elysia";

import { serverConfig } from "@/config/server/server.config";
import { FAST_GZIP_MAX_BYTES } from "@/utils/http/compression.utils";

import { compressionMiddleware } from "./compression.middleware";

test("compresses a top-level JSON array exactly like the same payload wrapped in an object", async () => {
	const items = Array.from({ length: 400 }, (_, i) => ({ id: `m-${i}`, title: `Metadata item ${i}`, year: 1900 + (i % 120) }));
	const app = new Elysia()
		.use(compressionMiddleware)
		.get("/array", () => items)
		.get("/object", () => ({ items }));

	const arrayResponse = await app.handle(new Request("http://localhost/array", { headers: { "accept-encoding": "gzip" } }));
	const objectResponse = await app.handle(new Request("http://localhost/object", { headers: { "accept-encoding": "gzip" } }));

	expect(arrayResponse.status).toBe(200);
	expect(arrayResponse.headers.get("content-encoding")).toBe("gzip");
	expect(arrayResponse.headers.get("content-type")).toContain("application/json");
	expect(objectResponse.headers.get("content-encoding")).toBe("gzip");

	const decodedArray = JSON.parse(gunzipSync(Buffer.from(await arrayResponse.arrayBuffer())).toString("utf-8"));
	expect(decodedArray).toEqual(items);
	expect(JSON.parse(gunzipSync(Buffer.from(await objectResponse.arrayBuffer())).toString("utf-8"))).toEqual({ items });
});

test("compresses large JSON responses with brotli when it is accepted", async () => {
	const items = Array.from({ length: 200 }, (_, i) => ({ id: i, payload: `Item ${i} `.repeat(100) }));
	const app = new Elysia().use(compressionMiddleware).get("/large-json", () => ({ items }));

	const res = await app.handle(
		new Request("http://localhost/large-json", {
			headers: { "accept-encoding": "gzip, deflate, br" },
		}),
	);

	expect(res.status).toBe(200);
	expect(res.headers.get("content-encoding")).toBe("br");
	expect(res.headers.get("vary")).toBe("Accept-Encoding");
	expect(res.headers.get("content-type")).toContain("application/json");

	const arrayBuffer = await res.arrayBuffer();
	expect(JSON.parse(brotliDecompressSync(Buffer.from(arrayBuffer)).toString("utf-8"))).toEqual({ items });
});

test("compresses large JSON with zstd for a zstd-only client and round-trips", async () => {
	const items = Array.from({ length: 200 }, (_, i) => ({ id: i, payload: `Item ${i} `.repeat(100) }));
	const app = new Elysia().use(compressionMiddleware).get("/zstd-json", () => ({ items }));

	const res = await app.handle(
		new Request("http://localhost/zstd-json", {
			headers: { "accept-encoding": "zstd" },
		}),
	);

	expect(res.status).toBe(200);
	expect(res.headers.get("content-encoding")).toBe("zstd");
	const body = Bun.zstdDecompressSync(new Uint8Array(await res.arrayBuffer()));
	expect(JSON.parse(body.toString("utf-8"))).toEqual({ items });
});

test("a browser offering gzip, deflate, br and zstd gets gzip for small JSON and zstd for large JSON", async () => {
	const app = new Elysia()
		.use(compressionMiddleware)
		.get("/small", () => ({ items: Array.from({ length: 100 }, (_, i) => ({ id: i, name: `Item ${i}` })) }))
		.get("/large", () => ({ items: Array.from({ length: 200 }, (_, i) => ({ id: i, payload: `Item ${i} `.repeat(100) })) }));

	const small = await app.handle(new Request("http://localhost/small", { headers: { "accept-encoding": "gzip, deflate, br, zstd" } }));
	const large = await app.handle(new Request("http://localhost/large", { headers: { "accept-encoding": "gzip, deflate, br, zstd" } }));

	expect(small.headers.get("content-encoding")).toBe("gzip");
	expect(JSON.parse(gunzipSync(new Uint8Array(await small.arrayBuffer())).toString("utf-8"))).toEqual({
		items: Array.from({ length: 100 }, (_, i) => ({ id: i, name: `Item ${i}` })),
	});
	expect(large.headers.get("content-encoding")).toBe("zstd");
	expect(JSON.parse(Bun.zstdDecompressSync(new Uint8Array(await large.arrayBuffer())).toString("utf-8"))).toEqual({
		items: Array.from({ length: 200 }, (_, i) => ({ id: i, payload: `Item ${i} `.repeat(100) })),
	});
});

test("a q=0 zstd refusal falls back to br for large responses", async () => {
	const items = Array.from({ length: 200 }, (_, i) => ({ id: i, payload: `Item ${i} `.repeat(100) }));
	const app = new Elysia().use(compressionMiddleware).get("/large-json", () => ({ items }));

	const res = await app.handle(
		new Request("http://localhost/large-json", {
			headers: { "accept-encoding": "gzip, deflate, br, zstd;q=0" },
		}),
	);

	expect(res.headers.get("content-encoding")).toBe("br");
	expect(JSON.parse(brotliDecompressSync(new Uint8Array(await res.arrayBuffer())).toString("utf-8"))).toEqual({ items });
});

test("prefers gzip for small JSON even when a browser offers br, and advertises it", async () => {
	const items = Array.from({ length: 100 }, (_, i) => ({ id: i, name: `Item ${i}` }));
	const app = new Elysia().use(compressionMiddleware).get("/small-json", () => ({ items }));

	const res = await app.handle(
		new Request("http://localhost/small-json", {
			headers: { "accept-encoding": "gzip, deflate, br" },
		}),
	);

	expect(res.status).toBe(200);
	expect(res.headers.get("content-encoding")).toBe("gzip");
	const arrayBuffer = await res.arrayBuffer();
	expect(arrayBuffer.byteLength).toBeLessThan(FAST_GZIP_MAX_BYTES);
	expect(JSON.parse(gunzipSync(Buffer.from(arrayBuffer)).toString("utf-8"))).toEqual({ items });
});

test("compresses large text responses with gzip when br is not accepted", async () => {
	const longText = "ReelVault Media Server ".repeat(100);
	const app = new Elysia().use(compressionMiddleware).get("/large-text", () => longText);

	const res = await app.handle(
		new Request("http://localhost/large-text", {
			headers: { "accept-encoding": "gzip, deflate" },
		}),
	);

	expect(res.status).toBe(200);
	expect(res.headers.get("content-encoding")).toBe("gzip");
	const arrayBuffer = await res.arrayBuffer();
	const decompressed = gunzipSync(Buffer.from(arrayBuffer)).toString("utf-8");
	expect(decompressed).toBe(longText);
});

test("compresses large responses with deflate when only deflate is accepted", async () => {
	const longText = "ReelVault Media Server ".repeat(100);
	const app = new Elysia().use(compressionMiddleware).get("/large-text", () => longText);

	const res = await app.handle(
		new Request("http://localhost/large-text", {
			headers: { "accept-encoding": "deflate" },
		}),
	);

	expect(res.status).toBe(200);
	expect(res.headers.get("content-encoding")).toBe("deflate");
	const arrayBuffer = await res.arrayBuffer();
	const decompressed = inflateSync(Buffer.from(arrayBuffer)).toString("utf-8");
	expect(decompressed).toBe(longText);
});

test("skips responses smaller than minSizeBytes threshold", async () => {
	const app = new Elysia().use(compressionMiddleware).get("/small", () => ({ status: "ok" }));

	const res = await app.handle(
		new Request("http://localhost/small", {
			headers: { "accept-encoding": "gzip, br" },
		}),
	);

	expect(res.status).toBe(200);
	expect(res.headers.get("content-encoding")).toBeNull();
	const body = await res.json();
	expect(body).toEqual({ status: "ok" });
});

test("skips responses when client sends no accept-encoding header", async () => {
	const app = new Elysia()
		.use(compressionMiddleware)
		.get("/large-json", () => ({ items: Array.from({ length: 100 }, (_, i) => ({ id: i })) }));

	const res = await app.handle(new Request("http://localhost/large-json"));

	expect(res.status).toBe(200);
	expect(res.headers.get("content-encoding")).toBeNull();
});

test("answers a compressed status(202, body) result with its own status and unwrapped body", async () => {
	const items = Array.from({ length: 200 }, (_, i) => ({ id: i, payload: `Item ${i} `.repeat(100) }));
	const app = new Elysia().use(compressionMiddleware).post("/bulk-refresh", ({ status }) => status(202, { items }));

	const res = await app.handle(
		new Request("http://localhost/bulk-refresh", {
			method: "POST",
			headers: { "accept-encoding": "gzip" },
		}),
	);

	expect(res.status).toBe(202);
	expect(res.headers.get("content-encoding")).toBe("gzip");
	expect(JSON.parse(gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf-8"))).toEqual({ items });
});

test("keeps the Vary fields the middleware chain already set", async () => {
	const items = Array.from({ length: 200 }, (_, i) => ({ id: i, payload: `Item ${i} `.repeat(100) }));
	const app = new Elysia()
		.onBeforeHandle(({ set }) => {
			set.headers.vary = "Origin";
		})
		.use(compressionMiddleware)
		.get("/cors-json", () => ({ items }));

	const res = await app.handle(
		new Request("http://localhost/cors-json", {
			headers: { "accept-encoding": "gzip" },
		}),
	);

	expect(res.headers.get("content-encoding")).toBe("gzip");
	expect(res.headers.get("vary")).toBe("Origin, Accept-Encoding");
});

test("advertises Accept-Encoding on an identity text response and leaves a record body unserialized", async () => {
	const text = "ReelVault Media Server ".repeat(100);
	const app = new Elysia()
		.use(compressionMiddleware)
		.get("/text", () => text)
		.get("/json", () => ({ data: "x".repeat(2048) }));

	const textRes = await app.handle(new Request("http://localhost/text", { headers: { "accept-encoding": "identity" } }));
	expect(textRes.headers.get("content-encoding")).toBeNull();
	expect(textRes.headers.get("vary")).toBe("Accept-Encoding");
	expect(await textRes.text()).toBe(text);

	const jsonRes = await app.handle(new Request("http://localhost/json", { headers: { "accept-encoding": "identity" } }));
	expect(jsonRes.headers.get("content-encoding")).toBeNull();
	// A record body's size is only known by serializing it; an identity response must not pay that.
	expect(jsonRes.headers.get("vary")).toBeNull();
	expect(await jsonRes.json()).toEqual({ data: "x".repeat(2048) });
});

test("advertises Accept-Encoding on an identity response whose multibyte body clears the size gate only in bytes", async () => {
	// 700 `ż`: 700 UTF-16 code units (below the 1 KiB gate) but 1,400 UTF-8 bytes (above it).
	const body = "ż".repeat(700);
	const short = "x".repeat(700);
	const app = new Elysia()
		.use(compressionMiddleware)
		.get("/multibyte", () => body)
		.get("/short", () => short);

	const identityRes = await app.handle(new Request("http://localhost/multibyte", { headers: { "accept-encoding": "identity" } }));
	expect(identityRes.headers.get("content-encoding")).toBeNull();
	expect(identityRes.headers.get("vary")).toBe("Accept-Encoding");
	expect(await identityRes.text()).toBe(body);

	// The same body is a compression candidate for a gzip client, so the identity
	// answer must vary too or a shared cache could replay it to a gzip client.
	const gzipRes = await app.handle(new Request("http://localhost/multibyte", { headers: { "accept-encoding": "gzip" } }));
	expect(gzipRes.headers.get("content-encoding")).toBe("gzip");
	expect(gzipRes.headers.get("vary")).toBe("Accept-Encoding");
	expect(gunzipSync(Buffer.from(await gzipRes.arrayBuffer())).toString("utf-8")).toBe(body);

	// A body under the gate in bytes as well stays unadvertised.
	const shortRes = await app.handle(new Request("http://localhost/short", { headers: { "accept-encoding": "identity" } }));
	expect(shortRes.headers.get("vary")).toBeNull();
	expect(await shortRes.text()).toBe(short);
});

test("answers 406 when the client refuses identity and offers no supported coding", async () => {
	const app = new Elysia().use(compressionMiddleware).get("/text", () => "hello");

	for (const acceptEncoding of ["identity;q=0", "*;q=0"]) {
		const res = await app.handle(new Request("http://localhost/text", { headers: { "accept-encoding": acceptEncoding } }));

		expect(res.status).toBe(406);
		expect(res.headers.get("vary")).toBe("Accept-Encoding");
		expect(await res.text()).toBe("");
	}
});

test("keeps an identity response when the header never refuses identity", async () => {
	const app = new Elysia().use(compressionMiddleware).get("/text", () => "hello");

	const refusedGzip = await app.handle(new Request("http://localhost/text", { headers: { "accept-encoding": "gzip;q=0" } }));
	expect(refusedGzip.status).toBe(200);
	expect(await refusedGzip.text()).toBe("hello");

	const noHeader = await app.handle(new Request("http://localhost/text"));
	expect(noHeader.status).toBe(200);
	expect(await noHeader.text()).toBe("hello");
});

test("compresses instead of answering 406 when a supported coding is acceptable despite an identity refusal", async () => {
	const body = "ReelVault Media Server ".repeat(100);
	const app = new Elysia().use(compressionMiddleware).get("/long-text", () => body);

	const res = await app.handle(new Request("http://localhost/long-text", { headers: { "accept-encoding": "identity;q=0, gzip" } }));

	expect(res.status).toBe(200);
	expect(res.headers.get("content-encoding")).toBe("gzip");
	expect(gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf-8")).toBe(body);
});

// String returns compress (below); the Blob returns the real playlist and
// segment routes make are never compressed — pinned by the next test.
test("compresses playlist text returned as a string whose content type differs from the configured one only by case", async () => {
	const playlist = "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4,\nsegment.ts\n".repeat(64);
	const app = new Elysia().use(compressionMiddleware).get("/playlist", ({ set }) => {
		set.headers["content-type"] = "application/x-mpegURL";

		return playlist;
	});

	const res = await app.handle(new Request("http://localhost/playlist", { headers: { "accept-encoding": "gzip" } }));

	expect(res.headers.get("content-encoding")).toBe("gzip");
	expect(gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf-8")).toBe(playlist);
});

test("leaves a playlist returned as a Blob uncompressed and byte-identical", async () => {
	const playlist = "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4,\nsegment.ts\n".repeat(64);
	const app = new Elysia().use(compressionMiddleware).get("/playlist", ({ set }) => {
		set.headers["content-type"] = "application/x-mpegURL";

		return new Blob([playlist], { type: "application/x-mpegURL" });
	});

	const res = await app.handle(new Request("http://localhost/playlist", { headers: { "accept-encoding": "gzip" } }));

	expect(res.status).toBe(200);
	expect(res.headers.get("content-encoding")).toBeNull();
	expect(res.headers.get("content-type")).toBe("application/x-mpegURL");
	expect(await res.text()).toBe(playlist);
});

test("leaves a large JSON body uncompressed for an identity-only client", async () => {
	const items = Array.from({ length: 200 }, (_, i) => ({ id: i, payload: `Item ${i} `.repeat(100) }));
	const app = new Elysia().use(compressionMiddleware).get("/large-json", () => ({ items }));

	const res = await app.handle(new Request("http://localhost/large-json", { headers: { "accept-encoding": "identity" } }));

	expect(res.status).toBe(200);
	expect(res.headers.get("content-encoding")).toBeNull();
	expect(await res.json()).toEqual({ items });
});

test("does not alter a response that already carries a content-encoding", async () => {
	const longText = "ReelVault Media Server ".repeat(100);
	const app = new Elysia().use(compressionMiddleware).get("/preset", ({ set }) => {
		set.headers["content-encoding"] = "gzip";

		return longText;
	});

	const res = await app.handle(new Request("http://localhost/preset", { headers: { "accept-encoding": "gzip" } }));

	expect(res.status).toBe(200);
	expect(res.headers.get("content-encoding")).toBe("gzip");
	expect(await res.text()).toBe(longText);
});

test("leaves a Response body untouched", async () => {
	const longText = "ReelVault Media Server ".repeat(100);
	const app = new Elysia()
		.use(compressionMiddleware)
		.get("/direct", () => new Response(longText, { headers: { "content-type": "text/plain; charset=utf-8" } }));

	const res = await app.handle(new Request("http://localhost/direct", { headers: { "accept-encoding": "gzip" } }));

	expect(res.status).toBe(200);
	expect(res.headers.get("content-encoding")).toBeNull();
	expect(await res.text()).toBe(longText);
});

test("leaves an empty string body unencoded", async () => {
	const app = new Elysia().use(compressionMiddleware).get("/empty", () => "");

	const res = await app.handle(new Request("http://localhost/empty", { headers: { "accept-encoding": "gzip" } }));

	expect(res.status).toBe(200);
	expect(res.headers.get("content-encoding")).toBeNull();
	expect(await res.text()).toBe("");
});

test("compresses a multi-byte text body by byte length, not character count", async () => {
	const body = "😀".repeat(300);
	const app = new Elysia().use(compressionMiddleware).get("/emoji", () => body);

	const res = await app.handle(new Request("http://localhost/emoji", { headers: { "accept-encoding": "gzip" } }));

	expect(res.headers.get("content-encoding")).toBe("gzip");
	expect(gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf-8")).toBe(body);
});

test("picks the encoding class from exact UTF-8 bytes, not the code-unit count, for a multi-byte body", async () => {
	// 40k emoji: 80k UTF-16 code units (under FAST_GZIP_MAX_BYTES) but 160k UTF-8
	// bytes (over it), so the large-body class must win.
	const body = "😀".repeat(40_000);
	const app = new Elysia().use(compressionMiddleware).get("/wide-emoji", () => body);

	const res = await app.handle(new Request("http://localhost/wide-emoji", { headers: { "accept-encoding": "gzip, zstd" } }));

	expect(res.headers.get("content-encoding")).toBe("zstd");
	expect(Bun.zstdDecompressSync(new Uint8Array(await res.arrayBuffer())).toString("utf-8")).toBe(body);
});

test("compresses a multi-byte JSON body by byte length, not character count", async () => {
	const record = { note: "😀".repeat(300) };
	const app = new Elysia().use(compressionMiddleware).get("/emoji-json", () => record);

	const res = await app.handle(new Request("http://localhost/emoji-json", { headers: { "accept-encoding": "gzip" } }));

	expect(res.headers.get("content-encoding")).toBe("gzip");
	expect(JSON.parse(gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf-8"))).toEqual(record);
});

test("compresses a byte body carrying a compressible content type", async () => {
	const payload = { items: Array.from({ length: 20 }, (_, i) => ({ id: i, text: "ReelVault media server ".repeat(20) })) };
	const bytes = new TextEncoder().encode(JSON.stringify(payload));
	const app = new Elysia().use(compressionMiddleware).get("/bytes-json", ({ set }) => {
		set.headers["content-type"] = "application/json; charset=utf-8";

		return bytes;
	});

	const res = await app.handle(new Request("http://localhost/bytes-json", { headers: { "accept-encoding": "gzip" } }));

	expect(res.headers.get("content-encoding")).toBe("gzip");
	expect(JSON.parse(gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf-8"))).toEqual(payload);
});

test("serves a small JSON body unencoded with the exact core content type for every Accept-Encoding", async () => {
	const app = new Elysia().use(compressionMiddleware).get("/small", () => ({ status: "ok" }));

	for (const acceptEncoding of ["gzip", "br", "zstd", "deflate", "*", "gzip, deflate, br, zstd", "identity"]) {
		const res = await app.handle(new Request("http://localhost/small", { headers: { "accept-encoding": acceptEncoding } }));

		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/json;charset=utf-8");
		expect(res.headers.get("content-encoding")).toBeNull();
		expect(res.headers.get("vary")).toBeNull();
		expect(await res.text()).toBe('{"status":"ok"}');
	}

	const noEncodingOffered = await app.handle(new Request("http://localhost/small"));
	expect(noEncodingOffered.headers.get("content-type")).toBe("application/json;charset=utf-8");
	expect(noEncodingOffered.headers.get("content-encoding")).toBeNull();
	expect(await noEncodingOffered.text()).toBe('{"status":"ok"}');
});

test("serves a small JSON body carrying the route-set content type verbatim", async () => {
	const app = new Elysia().use(compressionMiddleware).get("/small", ({ set }) => {
		set.headers["content-type"] = "application/json; charset=utf-8";

		return { status: "ok" };
	});

	const res = await app.handle(new Request("http://localhost/small", { headers: { "accept-encoding": "gzip" } }));

	expect(res.status).toBe(200);
	expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
	expect(res.headers.get("content-encoding")).toBeNull();
	expect(await res.text()).toBe('{"status":"ok"}');
});

test("serves the error-envelope body with its problem content type and status unencoded", async () => {
	const app = new Elysia().use(compressionMiddleware).get("/missing", ({ set }) => {
		set.status = 404;
		set.headers["content-type"] = "application/problem+json";

		return {
			type: "about:blank",
			title: "Not Found",
			status: 404,
			detail: "gone",
			instance: "/missing",
			statusCode: 404,
			code: "not_found",
		};
	});

	const res = await app.handle(new Request("http://localhost/missing", { headers: { "accept-encoding": "gzip" } }));

	expect(res.status).toBe(404);
	expect(res.headers.get("content-type")).toBe("application/problem+json");
	expect(res.headers.get("content-encoding")).toBeNull();
	const body = await res.json();
	expect(body.code).toBe("not_found");
	expect(body.status).toBe(404);
	expect(body.statusCode).toBe(404);
	expect(body.title).toBe("Not Found");
});

test("leaves a large JSON body for an excluded type unencoded with that type verbatim", async () => {
	const data = "x".repeat(2048);
	const app = new Elysia().use(compressionMiddleware).get("/large", ({ set }) => {
		set.headers["content-type"] = "image/png";

		return { data };
	});

	const res = await app.handle(new Request("http://localhost/large", { headers: { "accept-encoding": "gzip" } }));

	expect(res.status).toBe(200);
	expect(res.headers.get("content-type")).toBe("image/png");
	expect(res.headers.get("content-encoding")).toBeNull();
	const body = await res.json();
	expect(body.data).toBe(data);
});

test("leaves a large JSON body unencoded with the exact core content type when no encoding is offered", async () => {
	const data = "x".repeat(2048);
	const app = new Elysia().use(compressionMiddleware).get("/large", () => ({ data }));

	const res = await app.handle(new Request("http://localhost/large"));

	expect(res.status).toBe(200);
	expect(res.headers.get("content-type")).toBe("application/json;charset=utf-8");
	expect(res.headers.get("content-encoding")).toBeNull();
	const body = await res.json();
	expect(body.data).toBe(data);
});

test("serves small string bodies with no content type and no encoding", async () => {
	const helloBody = "hello";
	const longBody = "x".repeat(861);
	const app = new Elysia()
		.use(compressionMiddleware)
		.get("/hello", () => helloBody)
		.get("/long", () => longBody);

	for (const path of ["/hello", "/long"]) {
		const res = await app.handle(new Request(`http://localhost${path}`, { headers: { "accept-encoding": "gzip" } }));

		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBeNull();
		expect(res.headers.get("content-encoding")).toBeNull();
	}

	const hello = await app.handle(new Request("http://localhost/hello", { headers: { "accept-encoding": "gzip" } }));
	expect(await hello.text()).toBe(helloBody);
	const long = await app.handle(new Request("http://localhost/long", { headers: { "accept-encoding": "gzip" } }));
	expect(await long.text()).toBe(longBody);
});

test("leaves a large string body for an excluded type unencoded with that type verbatim", async () => {
	const body = "y".repeat(2048);
	const app = new Elysia().use(compressionMiddleware).get("/large", ({ set }) => {
		set.headers["content-type"] = "image/png";

		return body;
	});

	const res = await app.handle(new Request("http://localhost/large", { headers: { "accept-encoding": "gzip" } }));

	expect(res.status).toBe(200);
	expect(res.headers.get("content-type")).toBe("image/png");
	expect(res.headers.get("content-encoding")).toBeNull();
	expect(await res.text()).toBe(body);
});

test("serves byte bodies with no added content type unless the route set one", async () => {
	const small = new TextEncoder().encode("hi!");
	const large = new TextEncoder().encode("z".repeat(2048));
	const app = new Elysia()
		.use(compressionMiddleware)
		.get("/small", () => small)
		.get("/small-ct", ({ set }) => {
			set.headers["content-type"] = "application/json";

			return small;
		})
		.get("/large", () => large);

	const smallRes = await app.handle(new Request("http://localhost/small", { headers: { "accept-encoding": "gzip" } }));
	expect(smallRes.headers.get("content-type")).toBeNull();
	expect(smallRes.headers.get("content-encoding")).toBeNull();
	expect(await smallRes.text()).toBe("hi!");

	const typedRes = await app.handle(new Request("http://localhost/small-ct", { headers: { "accept-encoding": "gzip" } }));
	expect(typedRes.headers.get("content-type")).toBe("application/json");
	expect(typedRes.headers.get("content-encoding")).toBeNull();
	expect(await typedRes.text()).toBe("hi!");

	const largeRes = await app.handle(new Request("http://localhost/large", { headers: { "accept-encoding": "gzip" } }));
	expect(largeRes.headers.get("content-type")).toBeNull();
	expect(largeRes.headers.get("content-encoding")).toBeNull();
	expect(await largeRes.text()).toBe("z".repeat(2048));
});

test("answers status-wrapper small bodies with the wrapper status and the core content type per origin", async () => {
	const app = new Elysia()
		.use(compressionMiddleware)
		.post("/created", ({ status }) => status(202, { ok: true }))
		.get("/text", ({ status }) => status(201, "created-text"));

	const created = await app.handle(new Request("http://localhost/created", { method: "POST", headers: { "accept-encoding": "gzip" } }));
	expect(created.status).toBe(202);
	expect(created.headers.get("content-type")).toBe("application/json;charset=utf-8");
	expect(created.headers.get("content-encoding")).toBeNull();
	expect(await created.text()).toBe('{"ok":true}');

	const text = await app.handle(new Request("http://localhost/text", { headers: { "accept-encoding": "gzip" } }));
	expect(text.status).toBe(201);
	expect(text.headers.get("content-type")).toBeNull();
	expect(text.headers.get("content-encoding")).toBeNull();
	expect(await text.text()).toBe("created-text");
});

test("answers a 204 status-wrapper object body with no content type and no body", async () => {
	const app = new Elysia().use(compressionMiddleware).get("/empty", ({ status }) => status(204, { ok: true }));

	const res = await app.handle(new Request("http://localhost/empty", { headers: { "accept-encoding": "gzip" } }));

	expect(res.status).toBe(204);
	expect(res.headers.get("content-type")).toBeNull();
	expect(res.headers.get("content-encoding")).toBeNull();
	expect(await res.text()).toBe("");
});

test("answers a 304 status-wrapper body with no content type, no encoding and no body", async () => {
	const app = new Elysia()
		.use(compressionMiddleware)
		.get("/small", ({ status }) => status(304, { ok: true }))
		.get("/large", ({ status }) => status(304, { data: "x".repeat(2048) }));

	for (const path of ["/small", "/large"]) {
		const res = await app.handle(new Request(`http://localhost${path}`, { headers: { "accept-encoding": "gzip" } }));

		expect(res.status).toBe(304);
		expect(res.headers.get("content-type")).toBeNull();
		expect(res.headers.get("content-encoding")).toBeNull();
		expect(res.headers.get("vary")).toBeNull();
		expect(await res.text()).toBe("");
	}

	// A body-less status is not turned into 406 by an identity refusal: there is no representation to negotiate.
	const refusedIdentity = await app.handle(new Request("http://localhost/small", { headers: { "accept-encoding": "identity;q=0" } }));
	expect(refusedIdentity.status).toBe(304);
	expect(await refusedIdentity.text()).toBe("");
});

test("leaves a 304 Response carrying an etag unencoded and body-less", async () => {
	const app = new Elysia()
		.use(compressionMiddleware)
		.get("/not-modified", () => new Response(null, { status: 304, headers: { etag: '"abc123"' } }));

	const res = await app.handle(new Request("http://localhost/not-modified", { headers: { "accept-encoding": "gzip" } }));

	expect(res.status).toBe(304);
	expect(res.headers.get("etag")).toBe('"abc123"');
	expect(res.headers.get("content-encoding")).toBeNull();
	expect(await res.text()).toBe("");
});

test("serves large string and JSON bodies unencoded while compression is disabled in config", async () => {
	const longText = "ReelVault Media Server ".repeat(100);
	const data = "x".repeat(2048);
	const app = new Elysia()
		.use(compressionMiddleware)
		.get("/large-text", () => longText)
		.get("/large-json", () => ({ data }));

	const originalEnabled = serverConfig.compression.enabled;
	serverConfig.compression.enabled = false;
	try {
		const textRes = await app.handle(new Request("http://localhost/large-text", { headers: { "accept-encoding": "gzip" } }));

		expect(textRes.status).toBe(200);
		expect(textRes.headers.get("content-encoding")).toBeNull();
		expect(textRes.headers.get("content-type")).toBeNull();
		expect(await textRes.text()).toBe(longText);

		const jsonRes = await app.handle(new Request("http://localhost/large-json", { headers: { "accept-encoding": "gzip" } }));

		expect(jsonRes.status).toBe(200);
		expect(jsonRes.headers.get("content-encoding")).toBeNull();
		expect(jsonRes.headers.get("content-type")).toBe("application/json;charset=utf-8");
		const body = await jsonRes.json();
		expect(body.data).toBe(data);
	} finally {
		serverConfig.compression.enabled = originalEnabled;
	}
});
