import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import { Elysia } from "elysia";
import { env } from "@/config/env.config";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { getFileStats } from "@/utils/filesystem/file.utils";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { webStaticPlugin } from "./web-static.plugin";

let statCalls = 0;
const realGetFileStats = getFileStats;

mockModuleWithRealExports("@/utils/filesystem/file.utils", {
	getFileStats: async (path: string) => {
		statCalls += 1;

		return await realGetFileStats(path);
	},
});

let webRoot: string | undefined;

function seedWebRoot(): string {
	webRoot = mkdtempSync(join(tmpdir(), "reelvault-web-"));
	mkdirSync(join(webRoot, "assets"));
	writeFileSync(join(webRoot, "index.html"), "<!doctype html><html><head><title>ReelVault</title></head><body>ReelVault SPA</body></html>");
	writeFileSync(join(webRoot, "assets", "app-Q1W2E3.js"), "console.log('app');");
	writeFileSync(join(webRoot, "favicon.ico"), "ico");
	// Stable mtimes → stable ETag assertions across the test run.
	utimesSync(join(webRoot, "index.html"), new Date(0), new Date(0));

	return webRoot;
}

function testApp() {
	return new Elysia().get("/v1/health", () => ({ ok: true })).use(webStaticPlugin);
}

async function get(path: string, headers?: Record<string, string>): Promise<Response> {
	const init: RequestInit = headers ? { headers } : {};

	return await testApp().handle(new Request(`http://localhost${path}`, init));
}

/** Seeds a fresh web root with one asset and the sidecars the build would write for it. */
function seedAsset(name: string, identity: string, sidecars: { br?: boolean; gzip?: boolean }): void {
	const root = seedWebRoot();
	env.APP_WEB_DIST = root;
	const assetPath = join(root, "assets", name);
	writeFileSync(assetPath, identity);
	if (sidecars.br) writeFileSync(`${assetPath}.br`, brotliCompressSync(identity));
	if (sidecars.gzip) writeFileSync(`${assetPath}.gz`, gzipSync(identity));
}

afterEach(() => {
	if (webRoot) {
		removeTreeSync(webRoot);
		webRoot = undefined;
	}

	env.APP_WEB_DIST = undefined;
});

afterAll(() => {
	restoreModuleMocks();
});

describe("webStaticPlugin", () => {
	test("serves index.html at the root with no-cache", async () => {
		env.APP_WEB_DIST = seedWebRoot();

		const response = await get("/");

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toContain("text/html");
		expect(response.headers.get("Cache-Control")).toBe("no-cache");
		expect(await response.text()).toContain("ReelVault SPA");
	});

	test("falls back to index.html for extension-less routes", async () => {
		env.APP_WEB_DIST = seedWebRoot();

		const response = await get("/setup");

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toContain("text/html");
		expect(await response.text()).toContain("ReelVault SPA");
	});

	test("injects the same-origin API marker into the app entry only", async () => {
		env.APP_WEB_DIST = seedWebRoot();

		const entry = await get("/");
		expect(await entry.text()).toContain('meta name="reelvault-api-origin" content="same-origin"');

		const fallback = await get("/setup");
		expect(await fallback.text()).toContain('meta name="reelvault-api-origin" content="same-origin"');

		// The PWA precaches /index.html directly — it must carry the marker too.
		const directEntry = await get("/index.html");
		expect(await directEntry.text()).toContain('meta name="reelvault-api-origin" content="same-origin"');
		expect(directEntry.headers.get("Cache-Control")).toBe("no-cache");
		expect(directEntry.headers.get("Content-Type")).toContain("text/html");

		const asset = await get("/assets/app-Q1W2E3.js");
		expect(await asset.text()).toBe("console.log('app');");
	});

	test("serves hashed assets with immutable caching", async () => {
		env.APP_WEB_DIST = seedWebRoot();

		const response = await get("/assets/app-Q1W2E3.js");

		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
		expect(await response.text()).toContain("console.log");
	});

	test("answers 304 for a matching If-None-Match", async () => {
		env.APP_WEB_DIST = seedWebRoot();

		const first = await get("/");
		const etag = first.headers.get("ETag");

		const second = await get("/", { "If-None-Match": etag ?? "" });

		expect(second.status).toBe(304);
		expect(await second.text()).toBe("");
	});

	test("serves a byte range of an asset with 206 and Content-Range", async () => {
		env.APP_WEB_DIST = seedWebRoot();

		const response = await get("/assets/app-Q1W2E3.js", { Range: "bytes=12-23" });

		expect(response.status).toBe(206);
		expect(response.headers.get("Accept-Ranges")).toBe("bytes");
		expect(response.headers.get("Content-Range")).toBe("bytes 12-18/19");
		expect(await response.text()).toBe("'app');");
	});

	test("serves an open-ended and a suffix range", async () => {
		env.APP_WEB_DIST = seedWebRoot();

		const openEnded = await get("/assets/app-Q1W2E3.js", { Range: "bytes=12-" });
		expect(openEnded.status).toBe(206);
		expect(await openEnded.text()).toBe("'app');");

		// The seeded asset is `console.log('app');`, so its last three bytes are `');`.
		const suffix = await get("/assets/app-Q1W2E3.js", { Range: "bytes=-3" });
		expect(suffix.status).toBe(206);
		expect(await suffix.text()).toBe("');");
	});
});

describe("webStaticPlugin ranges, errors and API routes", () => {
	test("answers 416 with the full size for an unsatisfiable range", async () => {
		env.APP_WEB_DIST = seedWebRoot();

		const response = await get("/assets/app-Q1W2E3.js", { Range: "bytes=99999-" });

		expect(response.status).toBe(416);
		expect(response.headers.get("Content-Range")).toBe("bytes */19");
	});

	test("returns 404 for missing files with an extension", async () => {
		env.APP_WEB_DIST = seedWebRoot();

		const response = await get("/assets/missing.js");

		expect(response.status).toBe(404);
	});

	test("blocks path traversal outside the web root", async () => {
		const root = seedWebRoot();
		env.APP_WEB_DIST = root;
		// The secret sits beside the web root, where a traversal would reach it.
		const secretPath = join(root, "..", "secret.txt");
		writeFileSync(secretPath, "top secret");

		try {
			const response = await get("/..%2fsecret.txt");

			expect(response.status).toBe(404);
			expect(await response.text()).not.toContain("top secret");
		} finally {
			rmSync(secretPath, { force: true });
		}
	});

	test("keeps explicit /v1 routes ahead of the wildcard", async () => {
		env.APP_WEB_DIST = seedWebRoot();

		const response = await get("/v1/health");

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true });
	});

	test("unknown API paths never fall back to the SPA", async () => {
		env.APP_WEB_DIST = seedWebRoot();

		const response = await get("/v1/does-not-exist");

		expect(response.status).toBe(404);
		expect(await response.text()).not.toContain("ReelVault SPA");
	});

	test("stays API-only when no web dist exists", async () => {
		env.APP_WEB_DIST = join(tmpdir(), `reelvault-missing-${process.pid}`);

		expect((await get("/")).status).toBe(404);
		expect((await get("/setup")).status).toBe(404);
	});
});

const CSS = ".card{color:#123456;background:#abcdef;padding:8px;margin:4px}\n".repeat(64);
const JS = 'console.log("ReelVault");\n'.repeat(80);

describe("webStaticPlugin precompressed sidecars", () => {
	test("serves a brotli sidecar whose bytes decode to the original CSS", async () => {
		seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });

		const response = await get("/assets/app-Q1W2E3.css", { "Accept-Encoding": "br, gzip" });

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Encoding")).toBe("br");
		expect(response.headers.get("Vary")).toContain("Accept-Encoding");
		expect(response.headers.get("Content-Type")).toBe("text/css; charset=utf-8");
		expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
		const bytes = Buffer.from(await response.arrayBuffer());
		expect(response.headers.get("Content-Length")).toBe(String(bytes.length));
		expect(response.headers.get("ETag")).toContain('-br"');
		expect(brotliDecompressSync(bytes).toString()).toBe(CSS);
		expect(bytes.length).toBeLessThan(Buffer.byteLength(CSS));
	});

	test("serves a gzip sidecar whose bytes decode to the original JS", async () => {
		seedAsset("app-Q1W2E3.js", JS, { br: true, gzip: true });

		const response = await get("/assets/app-Q1W2E3.js", { "Accept-Encoding": "gzip" });

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Encoding")).toBe("gzip");
		expect(response.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
		expect(response.headers.get("ETag")).toContain('-gzip"');
		const bytes = Buffer.from(await response.arrayBuffer());
		expect(response.headers.get("Content-Length")).toBe(String(bytes.length));
		expect(gunzipSync(bytes).toString()).toBe(JS);
	});

	test("serves identity bytes when the client accepts no encoding", async () => {
		seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });

		const response = await get("/assets/app-Q1W2E3.css");

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Encoding")).toBeNull();
		expect(response.headers.get("Vary")).toContain("Accept-Encoding");
		expect(await response.text()).toBe(CSS);
	});
});

describe("webStaticPlugin conditional requests with sidecars", () => {
	test("revalidates a brotli representation with its encoding-aware ETag", async () => {
		seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });

		const first = await get("/assets/app-Q1W2E3.css", { "Accept-Encoding": "br" });
		const etag = first.headers.get("ETag");
		expect(etag).toContain('-br"');

		const second = await get("/assets/app-Q1W2E3.css", { "Accept-Encoding": "br", "If-None-Match": etag ?? "" });

		expect(second.status).toBe(304);
		expect(second.headers.get("ETag")).toBe(etag);
		expect(second.headers.get("Content-Encoding")).toBe("br");
		expect(second.headers.get("Vary")).toBe("Accept-Encoding");
		expect(second.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
		expect(await second.text()).toBe("");
	});

	test("does not answer a brotli request with an identity validator", async () => {
		seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });

		const identity = await get("/assets/app-Q1W2E3.css");
		const identityEtag = identity.headers.get("ETag");
		const br = await get("/assets/app-Q1W2E3.css", { "Accept-Encoding": "br", "If-None-Match": identityEtag ?? "" });

		expect(br.status).toBe(200);
		expect(br.headers.get("Content-Encoding")).toBe("br");
		expect(br.headers.get("ETag")).not.toBe(identityEtag);
	});

	test("uses identity bytes for a range even when a sidecar exists", async () => {
		seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });

		const response = await get("/assets/app-Q1W2E3.css", { "Accept-Encoding": "br", Range: "bytes=0-15" });

		expect(response.status).toBe(206);
		expect(response.headers.get("Content-Encoding")).toBeNull();
		expect(response.headers.get("Content-Range")).toBe(`bytes 0-15/${Buffer.byteLength(CSS)}`);
		expect(response.headers.get("Vary")).toContain("Accept-Encoding");
		expect(await response.text()).toBe(CSS.slice(0, 16));
	});

	test("serves identity when the build wrote no sidecar", async () => {
		seedAsset("app-Q1W2E3.css", CSS, { br: false, gzip: false });

		const response = await get("/assets/app-Q1W2E3.css", { "Accept-Encoding": "br, gzip" });

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Encoding")).toBeNull();
		expect(await response.text()).toBe(CSS);
	});

	test("falls back to gzip when brotli is accepted but its sidecar is missing", async () => {
		seedAsset("app-Q1W2E3.css", CSS, { br: false, gzip: true });

		const response = await get("/assets/app-Q1W2E3.css", { "Accept-Encoding": "br, gzip" });

		expect(response.headers.get("Content-Encoding")).toBe("gzip");
		expect(gunzipSync(Buffer.from(await response.arrayBuffer())).toString()).toBe(CSS);
	});

	test("falls back to gzip when brotli has q=0", async () => {
		seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });

		const response = await get("/assets/app-Q1W2E3.css", { "Accept-Encoding": "br;q=0, gzip" });

		expect(response.headers.get("Content-Encoding")).toBe("gzip");
		expect(gunzipSync(Buffer.from(await response.arrayBuffer())).toString()).toBe(CSS);
	});

	test("keeps the transformed app entry identity-encoded and no-cache", async () => {
		env.APP_WEB_DIST = seedWebRoot();

		const response = await get("/", { "Accept-Encoding": "br, gzip" });

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Encoding")).toBeNull();
		expect(response.headers.get("Cache-Control")).toBe("no-cache");
		const html = await response.text();
		expect(html).toContain('meta name="reelvault-api-origin" content="same-origin"');
		expect(html).toContain("ReelVault SPA");
	});
});

describe("webStaticPlugin after an in-place deploy", () => {
	test("answers 404 when a previously served asset was deleted", async () => {
		const root = seedWebRoot();
		env.APP_WEB_DIST = root;

		const first = await get("/assets/app-Q1W2E3.js");
		expect(first.status).toBe(200);
		expect(await first.text()).toBe("console.log('app');");

		rmSync(join(root, "assets", "app-Q1W2E3.js"));

		const second = await get("/assets/app-Q1W2E3.js");
		expect(second.status).toBe(404);
		expect(await second.text()).toBe("Not Found");
	});

	test("does not stat a missing asset twice within the cache window", async () => {
		env.APP_WEB_DIST = seedWebRoot();
		statCalls = 0;

		const first = await get("/assets/missing-Q1W2E3.js");
		const second = await get("/assets/missing-Q1W2E3.js");

		expect(first.status).toBe(404);
		expect(second.status).toBe(404);
		expect(statCalls).toBe(1);
	});
});
