import { expect, test } from "bun:test";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import Elysia from "elysia";
import { FAST_GZIP_MAX_BYTES } from "@/utils/compression.utils";
import { compressionMiddleware } from "./compression.middleware";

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
