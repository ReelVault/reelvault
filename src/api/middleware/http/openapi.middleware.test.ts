import { describe, expect, test } from "bun:test";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import openapi from "@elysiajs/openapi";
import Elysia from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { apiRouter } from "@/api/routes/api.routes";
import { serverConfig } from "@/config/server/server.config";
import { compressionMiddleware } from "./compression.middleware";
import { createOpenApiSpecCache, openApiDocumentation, openapiMiddleware } from "./openapi.middleware";
import { describeSpecParameters } from "./openapi-parameter-descriptions.utils";
import { clearRateLimitBuckets } from "./rate-limit.middleware";

const specUrl = `http://localhost${serverConfig.api.openapi.path}/json`;
const STRONG_ETAG_PATTERN = /^"[0-9a-f]{64}"$/;
const STALE_ETAG = '"0000000000000000000000000000000000000000000000000000000000000000"';

function cachedApp() {
	return new Elysia().use(compressionMiddleware).use(openapiMiddleware).use(apiRouter);
}

const decoders = {
	gzip: (bytes: Uint8Array) => gunzipSync(bytes).toString("utf-8"),
	deflate: (bytes: Uint8Array) => inflateSync(bytes).toString("utf-8"),
	br: (bytes: Uint8Array) => brotliDecompressSync(bytes).toString("utf-8"),
	zstd: (bytes: Uint8Array) => Bun.zstdDecompressSync(bytes).toString("utf-8"),
} as const;

type SpecEncoding = keyof typeof decoders;

function decodeSpec(bytes: Uint8Array, encoding: string | null): string {
	if (encoding === null) return new TextDecoder().decode(bytes);
	return decoders[encoding as SpecEncoding](bytes);
}

async function identitySpecText(app: { handle(request: Request): Promise<Response> }): Promise<string> {
	const response = await app.handle(new Request(specUrl));

	return await response.text();
}

function dynamicApp() {
	return new Elysia().use(openapi({ path: serverConfig.api.openapi.path, documentation: openApiDocumentation })).use(apiRouter);
}

describe("published OpenAPI document", () => {
	// This case runs first in the file: the module-level spec cache is still cold,
	// so a gzip first request is what primes it. Later files sharing the process
	// cannot weaken it into a warm-path test within this file.
	test("primes the spec cache from a gzip first request and revalidates it to a body-less 304", async () => {
		const app = cachedApp();
		const first = await app.handle(new Request(specUrl, { headers: { "accept-encoding": "gzip" } }));

		expect(first.status).toBe(200);
		expect(first.headers.get("Content-Encoding")).toBe("gzip");
		expect(first.headers.get("Cache-Control")).toBe("public, max-age=3600");
		expect(first.headers.get("Vary")).toBe("Accept-Encoding");
		expect(first.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
		const etag = first.headers.get("ETag");
		expect(etag).toMatch(STRONG_ETAG_PATTERN);
		expect(decodeSpec(new Uint8Array(await first.arrayBuffer()), "gzip")).toBe(await identitySpecText(app));

		const second = await app.handle(new Request(specUrl, { headers: { "accept-encoding": "gzip", "if-none-match": etag ?? "" } }));

		expect(second.status).toBe(304);
		expect(await second.text()).toBe("");
	});

	test.each([
		["gzip", "gzip"],
		["deflate", "deflate"],
		["br", "br"],
		["zstd", "zstd"],
		["identity", null],
		["gzip, deflate, br, zstd", "zstd"],
		["gzip;q=0, br;q=0.5", "br"],
		["gzip;q=0", null],
	])("serves the spec to %s as %s with validators and a 304 revalidation", async (acceptEncoding, encoding) => {
		const app = cachedApp();
		const response = await app.handle(new Request(specUrl, { headers: { "accept-encoding": acceptEncoding } }));

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Encoding")).toBe(encoding);
		expect(response.headers.get("Cache-Control")).toBe("public, max-age=3600");
		expect(response.headers.get("Vary")).toBe("Accept-Encoding");
		const etag = response.headers.get("ETag");
		expect(etag).toMatch(STRONG_ETAG_PATTERN);
		expect(decodeSpec(new Uint8Array(await response.arrayBuffer()), encoding)).toBe(await identitySpecText(app));

		const revalidated = await app.handle(
			new Request(specUrl, { headers: { "accept-encoding": acceptEncoding, "if-none-match": etag ?? "" } }),
		);

		expect(revalidated.status).toBe(304);
		expect(await revalidated.text()).toBe("");
	});

	test("answers a stale validator with the full gzip document", async () => {
		const app = cachedApp();
		const response = await app.handle(new Request(specUrl, { headers: { "accept-encoding": "gzip", "if-none-match": STALE_ETAG } }));

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Encoding")).toBe("gzip");
		expect(response.headers.get("ETag")).toMatch(STRONG_ETAG_PATTERN);
		expect(decodeSpec(new Uint8Array(await response.arrayBuffer()), "gzip")).toBe(await identitySpecText(app));
	});

	test("answers a HEAD spec request with the gzip length and no body", async () => {
		const app = cachedApp();
		const get = await app.handle(new Request(specUrl, { headers: { "accept-encoding": "gzip" } }));
		const getLength = (await get.arrayBuffer()).byteLength;

		const head = await app.handle(new Request(specUrl, { method: "HEAD", headers: { "accept-encoding": "gzip" } }));

		expect(head.status).toBe(200);
		expect(head.headers.get("Content-Encoding")).toBe("gzip");
		expect(head.headers.get("Content-Length")).toBe(String(getLength));
		expect(await head.text()).toBe("");
	});

	test("revalidates a repeated spec request to a body-less 304", async () => {
		const app = cachedApp();
		const first = await app.handle(new Request(specUrl));

		expect(first.status).toBe(200);
		const etag = first.headers.get("ETag");
		expect(etag).toMatch(STRONG_ETAG_PATTERN);
		expect(first.headers.get("Cache-Control")).toBe("public, max-age=3600");

		const second = await app.handle(new Request(specUrl, { headers: { "If-None-Match": etag ?? "" } }));
		expect(second.status).toBe(304);
		expect(await second.text()).toBe("");
	});

	test("serves the same document as a freshly generated plugin, parameter descriptions stamped", async () => {
		const cached = await cachedApp().handle(new Request(specUrl));
		const dynamic = await dynamicApp().handle(new Request(specUrl));

		// The cache capture stamps the parameter glossary onto the plugin's document;
		// a fresh generation gets the same stamp before the comparison.
		expect(await cached.json()).toEqual(describeSpecParameters(await dynamic.json()));
	});
});

describe("OpenAPI UI page", () => {
	test("declares noindex robots metadata and loads the pinned, integrity-checked API reference script", async () => {
		const app = cachedApp();
		const response = await app.handle(new Request(`http://localhost${serverConfig.api.openapi.path}`));
		const html = await response.text();

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toContain("text/html");
		expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
		expect(html).toContain(
			'<script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.89.0/dist/browser/standalone.min.js" crossorigin integrity="sha384-xe2T/vWpnA8/GyHv6E94/qAF/Ajwj9UzVI2Q5fRon0voFzu5RRIIc+3+XDsFp5zB"></script>',
		);
		expect(html).not.toContain("@scalar/api-reference@latest");
	});
});

describe("primed OpenAPI document", () => {
	test("priming a fresh cache captures the published document and freezes it against later routes", () => {
		const cache = createOpenApiSpecCache();
		const app: Elysia = new Elysia();
		app.use(compressionMiddleware);
		app.use(openapiMiddleware);
		app.use(apiRouter);

		expect(cache.prime(app)).toBe(true);
		app.get("/openapi-prime-probe", () => "probe");
		expect(cache.prime(app)).toBe(true);

		const primed = cache.current();
		expect(primed?.etag).toMatch(STRONG_ETAG_PATTERN);
		expect(primed?.body.includes('"/v1/health/live"')).toBe(true);
		expect(primed?.body.includes('"operationId":"getHealthLive"')).toBe(true);
		expect(primed?.body.includes('"/openapi-prime-probe"')).toBe(false);
	});

	test("priming returns false when the spec handler throws, leaving the cache cold for the lazy path", () => {
		const cache = createOpenApiSpecCache();
		const app = {
			routes: [
				{
					method: "GET",
					path: `${serverConfig.api.openapi.path}/json`,
					handler: () => {
						throw new Error("spec generation exploded");
					},
				},
			],
		};

		expect(cache.prime(app)).toBe(false);
		expect(cache.current()).toBeUndefined();
	});

	test("priming refuses an empty document so a racing registration cannot freeze an incomplete spec", () => {
		const cache = createOpenApiSpecCache();
		const app = {
			routes: [{ method: "GET", path: `${serverConfig.api.openapi.path}/json`, handler: () => ({ paths: {} }) }],
		};

		expect(cache.prime(app)).toBe(false);
		expect(cache.current()).toBeUndefined();
	});

	test("priming returns false when the app has no spec route", () => {
		const cache = createOpenApiSpecCache();

		expect(cache.prime({ routes: [] })).toBe(false);
		expect(cache.current()).toBeUndefined();
	});
});

describe("OpenAPI surface budget", () => {
	test("refuses the request past the per-address budget with the shared rate-limit code", async () => {
		clearRateLimitBuckets();
		const app = new Elysia().use(domainErrorsMiddleware).use(openapiMiddleware);
		const statuses: number[] = [];
		let limitedCode: unknown;
		for (let index = 0; index < 61; index++) {
			const response = await app.handle(new Request(specUrl));
			statuses.push(response.status);
			if (response.status === 429) limitedCode = ((await response.json()) as { code?: unknown }).code;
		}
		clearRateLimitBuckets();

		expect(statuses.slice(0, 60)).toEqual(Array.from({ length: 60 }, () => 200));
		expect(statuses[60]).toBe(429);
		expect(limitedCode).toBe("rate_limit.exceeded");
	});
});
