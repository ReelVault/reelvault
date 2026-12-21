import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";

import { Elysia } from "elysia";

import { compressionMiddleware } from "@/api/middleware/http/compression.middleware";
import { env } from "@/config/env.config";
import { pluginRegistry } from "@/plugins/lifecycle/plugin.registry";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { getFileStats } from "@/utils/filesystem/file.utils";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { buildWebStaticRoutes, webStaticPlugin, type WebStaticRouteHandler } from "./web-static.plugin";

let statCalls = 0;
let statFailureSuffix: string | undefined;
const realGetFileStats = getFileStats;

mockModuleWithRealExports("@/utils/filesystem/file.utils", {
	getFileStats: async (path: string) => {
		statCalls += 1;
		if (statFailureSuffix && path.endsWith(statFailureSuffix)) throw new Error("stat failure sentinel");

		return await realGetFileStats(path);
	},
});

let webRoot: string | undefined;

/**
 * A deliberately oversized entry (the real 2.7 KB one gzips to 933 B): only a
 * gzip above the compression middleware's 1 KiB floor lets a double-compressed
 * body actually show in a test.
 */
function entryHtml(): string {
	const rows = Array.from(
		{ length: 140 },
		(_, index) => `<p data-row="${index}">Row ${index}: the quick brown fox jumps over the lazy dog ${(index * 7919) % 10007} times.</p>`,
	).join("");

	return `<!doctype html><html><head><title>ReelVault</title></head><body><div id="root">ReelVault SPA</div>${rows}<script type="module" src="/assets/app-Q1W2E3.js"></script></body></html>`;
}

function seedWebRoot(): string {
	webRoot = mkdtempSync(join(tmpdir(), "reelvault-web-"));
	mkdirSync(join(webRoot, "assets"));
	writeFileSync(join(webRoot, "index.html"), entryHtml());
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
function seedAsset(name: string, identity: string, sidecars: { br?: boolean; gzip?: boolean }): string {
	const root = seedWebRoot();
	env.APP_WEB_DIST = root;
	const assetPath = join(root, "assets", name);
	writeFileSync(assetPath, identity);
	if (sidecars.br) writeFileSync(`${assetPath}.br`, brotliCompressSync(identity));
	if (sidecars.gzip) writeFileSync(`${assetPath}.gz`, gzipSync(identity));

	return root;
}

afterEach(() => {
	if (webRoot) {
		removeTreeSync(webRoot);
		webRoot = undefined;
	}

	env.APP_WEB_DIST = undefined;
	env.APP_SECURE = undefined;
	statFailureSuffix = undefined;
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

		const first = await get("/", { "Accept-Encoding": "gzip" });
		const etag = first.headers.get("ETag");

		// The identity ETag validates both representations, so a client that
		// cached the gzip one revalidates without offering gzip again.
		const second = await get("/", { "If-None-Match": etag ?? "" });

		expect(second.status).toBe(304);
		expect(second.headers.get("ETag")).toBe(etag);
		expect(second.headers.get("Vary")).toContain("Accept-Encoding");
		expect(second.headers.get("Content-Encoding")).toBeNull();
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

	test("refuses a ..%20 segment naming a file outside the web root", async () => {
		const root = seedWebRoot();
		env.APP_WEB_DIST = root;
		// On Windows ".. " normalizes to "..", reaching the secret beside the root.
		const secretPath = join(root, "..", "secret-space.txt");
		writeFileSync(secretPath, "top secret");

		try {
			const response = await get("/..%20/secret-space.txt");

			expect(response.status).toBe(404);
			expect(await response.text()).not.toContain("top secret");
		} finally {
			rmSync(secretPath, { force: true });
		}
	});

	test("refuses an extension-less ..%20 segment instead of serving the app entry", async () => {
		env.APP_WEB_DIST = seedWebRoot();

		const response = await get("/..%20");

		expect(response.status).toBe(404);
		expect(await response.text()).not.toContain("ReelVault SPA");
	});

	test("refuses a symlink inside the web root that points outside it", async () => {
		const root = seedWebRoot();
		env.APP_WEB_DIST = root;
		// The secret sits beside the web root, where the planted link points.
		const secretPath = join(root, "..", "secret-link.txt");
		writeFileSync(secretPath, "top secret");
		const linkPath = join(root, "assets", "link.txt");

		try {
			try {
				symlinkSync(secretPath, linkPath);
			} catch {
				// The host cannot create symlinks (Windows without the privilege):
				// there is no link for the handler to follow or refuse.
				return;
			}

			const response = await get("/assets/link.txt");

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

describe("webStaticPlugin static file allowlist", () => {
	test("refuses hidden files and files with unknown extensions inside the web root", async () => {
		const root = seedWebRoot();
		env.APP_WEB_DIST = root;
		writeFileSync(join(root, ".env"), "DB_SECRET=top-secret");
		mkdirSync(join(root, ".git"));
		writeFileSync(join(root, ".git", "config.json"), '{"secret":"top-secret"}');
		writeFileSync(join(root, "secret.sh"), "top-secret");

		expect((await get("/.env")).status).toBe(404);
		expect((await get("/.git/config.json")).status).toBe(404);
		expect((await get("/secret.sh")).status).toBe(404);
		expect(await (await get("/.env")).text()).not.toContain("top-secret");
		expect(await (await get("/secret.sh")).text()).not.toContain("top-secret");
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

	test("serves a brotli sidecar when the build wrote no gzip sidecar", async () => {
		seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: false });

		const response = await get("/assets/app-Q1W2E3.css", { "Accept-Encoding": "br, gzip" });

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Encoding")).toBe("br");
		expect(response.headers.get("ETag")).toContain('-br"');
		expect(brotliDecompressSync(Buffer.from(await response.arrayBuffer())).toString()).toBe(CSS);
	});

	test("serves identity bytes when the client accepts no encoding", async () => {
		seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });

		const response = await get("/assets/app-Q1W2E3.css");

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Encoding")).toBeNull();
		expect(response.headers.get("Vary")).toContain("Accept-Encoding");
		expect(await response.text()).toBe(CSS);
	});

	test("serves identity bytes when the brotli sidecar points outside the web root", async () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: false });
		// The planted sidecar link names a secret beside the web root.
		const secretPath = join(root, "..", "secret-sidecar.txt");
		writeFileSync(secretPath, "top secret");
		const sidecarPath = join(root, "assets", "app-Q1W2E3.css.br");
		rmSync(sidecarPath);

		try {
			try {
				symlinkSync(secretPath, sidecarPath);
			} catch {
				// The host cannot create symlinks (Windows without the privilege):
				// there is no link for the handler to follow or refuse.
				return;
			}

			const response = await get("/assets/app-Q1W2E3.css", { "Accept-Encoding": "br" });

			expect(response.status).toBe(200);
			expect(response.headers.get("Content-Encoding")).toBeNull();
			expect(await response.text()).toBe(CSS);
		} finally {
			rmSync(secretPath, { force: true });
		}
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

	test("keeps the transformed app entry no-cache and gzips it when the browser accepts gzip", async () => {
		env.APP_WEB_DIST = seedWebRoot();

		const response = await get("/", { "Accept-Encoding": "br, gzip" });

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Encoding")).toBe("gzip");
		expect(response.headers.get("Cache-Control")).toBe("no-cache");
		const html = gunzipSync(Buffer.from(await response.arrayBuffer())).toString();
		expect(html).toContain('meta name="reelvault-api-origin" content="same-origin"');
		expect(html).toContain("ReelVault SPA");
	});
});

describe("webStaticPlugin SPA entry encoding", () => {
	test("serves the entry gzipped with Vary when the client accepts gzip", async () => {
		env.APP_WEB_DIST = seedWebRoot();

		const identityHtml = await (await get("/")).text();
		const response = await get("/", { "Accept-Encoding": "gzip" });

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Encoding")).toBe("gzip");
		expect(response.headers.get("Vary")).toContain("Accept-Encoding");
		const bytes = Buffer.from(await response.arrayBuffer());
		expect(gunzipSync(bytes).toString()).toBe(identityHtml);
		expect(bytes.length).toBeLessThan(Buffer.byteLength(identityHtml));
	});

	test("serves the entry identity with Vary when the client does not accept gzip", async () => {
		env.APP_WEB_DIST = seedWebRoot();

		const response = await get("/", { "Accept-Encoding": "br" });

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Encoding")).toBeNull();
		expect(response.headers.get("Vary")).toContain("Accept-Encoding");
		expect(await response.text()).toContain("ReelVault SPA");
	});

	test("serves the entry identity when the client refuses gzip with q=0", async () => {
		env.APP_WEB_DIST = seedWebRoot();

		const response = await get("/", { "Accept-Encoding": "gzip;q=0, *" });

		expect(response.headers.get("Content-Encoding")).toBeNull();
		expect(await response.text()).toContain("ReelVault SPA");
	});

	test("serves the entry gzipped for an uppercase GZIP offer", async () => {
		env.APP_WEB_DIST = seedWebRoot();

		const response = await get("/", { "Accept-Encoding": "GZIP" });

		expect(response.headers.get("Content-Encoding")).toBe("gzip");
		expect(gunzipSync(Buffer.from(await response.arrayBuffer())).toString()).toContain("ReelVault SPA");
	});

	test("merges Vary with the Origin the CORS layer already set", async () => {
		env.APP_WEB_DIST = seedWebRoot();
		const app = new Elysia()
			.onRequest(({ set }) => {
				set.headers.vary = "Origin";
			})
			.use(webStaticPlugin);

		const response = await app.handle(new Request("http://localhost/", { headers: { "Accept-Encoding": "gzip" } }));

		expect(response.headers.get("Vary")).toBe("Origin, Accept-Encoding");
	});

	test("passes the precompressed entry through the compression middleware without re-encoding it", async () => {
		// The middleware passes the entry through (its content-encoding bail, and the
		// octet-stream fallback type for the identity body); the decode assertion is
		// what catches a re-encoded body, which gunzips to gzip bytes, not HTML.
		env.APP_WEB_DIST = seedWebRoot();
		const app = new Elysia().use(compressionMiddleware).use(webStaticPlugin);
		const identityHtml = await (await app.handle(new Request("http://localhost/"))).text();

		const response = await app.handle(new Request("http://localhost/", { headers: { "Accept-Encoding": "br, gzip" } }));

		expect(response.headers.get("Content-Encoding")).toBe("gzip");
		expect(gunzipSync(Buffer.from(await response.arrayBuffer())).toString()).toBe(identityHtml);
	});

	test("rebuilds the precomputed gzip when index.html changes", async () => {
		const root = seedWebRoot();
		env.APP_WEB_DIST = root;
		const first = await get("/", { "Accept-Encoding": "gzip" });
		expect(gunzipSync(Buffer.from(await first.arrayBuffer())).toString()).toContain("ReelVault SPA");

		// Same byte length, new mtime: only the stat key can notice the swap.
		writeFileSync(join(root, "index.html"), entryHtml().replace("ReelVault SPA", "ReelVault SPB"));
		utimesSync(join(root, "index.html"), new Date(1_700_000_000_000), new Date(1_700_000_000_000));

		const second = await get("/", { "Accept-Encoding": "gzip" });
		const html = gunzipSync(Buffer.from(await second.arrayBuffer())).toString();
		expect(html).toContain("ReelVault SPB");
		expect(html).not.toContain("ReelVault SPA");
	});
});

describe("webStaticPlugin sidecar stat failures", () => {
	test("serves brotli when the gzip sidecar stat fails", async () => {
		seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });
		statFailureSuffix = ".css.gz";

		const response = await get("/assets/app-Q1W2E3.css", { "Accept-Encoding": "br, gzip" });

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Encoding")).toBe("br");
		expect(brotliDecompressSync(Buffer.from(await response.arrayBuffer())).toString()).toBe(CSS);
	});

	test("refuses to serve gzip when the brotli sidecar stat fails", async () => {
		seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });
		statFailureSuffix = ".css.br";

		const response = await get("/assets/app-Q1W2E3.css", { "Accept-Encoding": "br, gzip" });

		expect(response.status).toBe(500);
		expect(response.headers.get("Content-Encoding")).toBeNull();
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

/** Fixed mtime for enumerated-route ETags: whole seconds, so any filesystem stores it exactly. */
const FIXED_MTIME = new Date(1_700_000_000_000);
const FIXED_MTIME_MS = 1_700_000_000_000;

function enumeratedHandler(routes: ReturnType<typeof buildWebStaticRoutes>, routePath: string): WebStaticRouteHandler {
	const route = routes[routePath];
	if (!route) throw new Error(`missing enumerated route ${routePath}`);

	return route.GET;
}

describe("webStaticPlugin boot-enumerated routes", () => {
	test("enumerates servable files only, leaving the SPA entry and sidecars to the wildcard", () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });

		const routes = buildWebStaticRoutes(root);

		expect(Object.keys(routes).toSorted()).toEqual(["/assets/app-Q1W2E3.css", "/assets/app-Q1W2E3.js", "/favicon.ico"]);
	});

	test("leaves /robots.txt to the robots route instead of enumerating a bundled file", () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });
		writeFileSync(join(root, "robots.txt"), "User-agent: *\nAllow: /\n");

		expect(buildWebStaticRoutes(root)["/robots.txt"]).toBeUndefined();
	});

	test("serves an enumerated asset with baked content type, cache policy and ETag", async () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });
		utimesSync(join(root, "assets", "app-Q1W2E3.css"), FIXED_MTIME, FIXED_MTIME);
		const handler = enumeratedHandler(buildWebStaticRoutes(root), "/assets/app-Q1W2E3.css");

		const response = handler(new Request("http://localhost/assets/app-Q1W2E3.css"));

		expect(response?.status).toBe(200);
		expect(response?.headers.get("Content-Type")).toBe("text/css; charset=utf-8");
		expect(response?.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
		expect(response?.headers.get("ETag")).toBe(`W/"${FIXED_MTIME_MS}-${Buffer.byteLength(CSS)}"`);
		expect(response?.headers.get("Content-Length")).toBe(String(Buffer.byteLength(CSS)));
		expect(response?.headers.get("Vary")).toContain("Accept-Encoding");
		expect(await response?.text()).toBe(CSS);
	});

	test("serves the brotli variant with its encoding-aware ETag", async () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });
		utimesSync(join(root, "assets", "app-Q1W2E3.css.br"), FIXED_MTIME, FIXED_MTIME);
		const handler = enumeratedHandler(buildWebStaticRoutes(root), "/assets/app-Q1W2E3.css");

		const response = handler(new Request("http://localhost/assets/app-Q1W2E3.css", { headers: { "Accept-Encoding": "br, gzip" } }));

		expect(response?.status).toBe(200);
		expect(response?.headers.get("Content-Encoding")).toBe("br");
		expect(response?.headers.get("ETag")).toBe(`W/"${FIXED_MTIME_MS}-${statSync(join(root, "assets", "app-Q1W2E3.css.br")).size}-br"`);
		const bytes = Buffer.from(await (response?.arrayBuffer() ?? new ArrayBuffer(0)));
		expect(brotliDecompressSync(bytes).toString()).toBe(CSS);
	});

	test("serves identity bytes when the brotli sidecar is a symlink planted before enumeration", async () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: false });
		// The planted sidecar link names a secret beside the web root.
		const secretPath = join(root, "..", "secret-enumerated-sidecar.txt");
		writeFileSync(secretPath, "top secret");
		const sidecarPath = join(root, "assets", "app-Q1W2E3.css.br");
		rmSync(sidecarPath);

		try {
			try {
				symlinkSync(secretPath, sidecarPath);
			} catch {
				// The host cannot create symlinks (Windows without the privilege):
				// there is no link for the enumeration to refuse.
				return;
			}

			const handler = enumeratedHandler(buildWebStaticRoutes(root), "/assets/app-Q1W2E3.css");
			const response = handler(new Request("http://localhost/assets/app-Q1W2E3.css", { headers: { "Accept-Encoding": "br" } }));

			expect(response?.status).toBe(200);
			expect(response?.headers.get("Content-Encoding")).toBeNull();
			expect(response?.headers.get("ETag")).not.toContain('-br"');
			expect(await response?.text()).toBe(CSS);
		} finally {
			rmSync(secretPath, { force: true });
		}
	});

	test("answers 304 for a matching enumerated variant ETag", async () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });
		const handler = enumeratedHandler(buildWebStaticRoutes(root), "/assets/app-Q1W2E3.css");
		const first = handler(new Request("http://localhost/assets/app-Q1W2E3.css", { headers: { "Accept-Encoding": "br" } }));
		const etag = first?.headers.get("ETag");

		const second = handler(
			new Request("http://localhost/assets/app-Q1W2E3.css", { headers: { "Accept-Encoding": "br", "If-None-Match": etag ?? "" } }),
		);

		expect(second?.status).toBe(304);
		expect(second?.headers.get("ETag")).toBe(etag);
		expect(second?.headers.get("Content-Encoding")).toBe("br");
		expect(second?.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
		expect(second?.headers.get("Vary")).toBe("Accept-Encoding");
		expect(await second?.text()).toBe("");
	});
});

describe("webStaticPlugin boot-enumerated routes: security headers", () => {
	test("omits HSTS on a plain HTTP enumerated asset while keeping the locked-down headers", async () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });
		const handler = enumeratedHandler(buildWebStaticRoutes(root), "/assets/app-Q1W2E3.css");

		const response = handler(new Request("http://localhost/assets/app-Q1W2E3.css"));

		expect(response?.status).toBe(200);
		expect(response?.headers.get("Strict-Transport-Security")).toBeNull();
		expect(response?.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(response?.headers.get("X-Frame-Options")).toBe("DENY");
		expect(response?.headers.get("X-Robots-Tag")).toBe("noindex, nofollow, noarchive, nosnippet, noimageindex");
		expect(response?.headers.get("Referrer-Policy")).toBe("no-referrer");
		expect(response?.headers.get("Permissions-Policy")).toBe("camera=(), microphone=(), geolocation=()");
		expect(response?.headers.get("Content-Security-Policy")).toBe(
			"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://api.dicebear.com; media-src 'self' blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'",
		);
		expect(await response?.text()).toBe(CSS);
	});

	test("adds HSTS to an enumerated asset served over HTTPS", () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });
		const handler = enumeratedHandler(buildWebStaticRoutes(root), "/assets/app-Q1W2E3.css");

		const response = handler(new Request("https://localhost/assets/app-Q1W2E3.css"));

		expect(response?.status).toBe(200);
		expect(response?.headers.get("Strict-Transport-Security")).toBe("max-age=31536000");
		expect(response?.headers.get("X-Content-Type-Options")).toBe("nosniff");
	});

	test("repeats HSTS on a 304 for an HTTPS enumerated asset", () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });
		const handler = enumeratedHandler(buildWebStaticRoutes(root), "/assets/app-Q1W2E3.css");
		const first = handler(new Request("https://localhost/assets/app-Q1W2E3.css", { headers: { "Accept-Encoding": "br" } }));
		const etag = first?.headers.get("ETag");

		const second = handler(
			new Request("https://localhost/assets/app-Q1W2E3.css", { headers: { "Accept-Encoding": "br", "If-None-Match": etag ?? "" } }),
		);

		expect(second?.status).toBe(304);
		expect(second?.headers.get("Strict-Transport-Security")).toBe("max-age=31536000");
		expect(second?.headers.get("X-Content-Type-Options")).toBe("nosniff");
	});
});

const ENUMERATED_WEB_UI_CSP =
	"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://api.dicebear.com; media-src 'self' blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'";

/** The full literal header set of the identity CSS variant over HTTP, in `Headers` iteration order. */
function identityCssEntries(): Array<[string, string]> {
	return [
		["accept-ranges", "bytes"],
		["cache-control", "public, max-age=31536000, immutable"],
		["content-length", String(Buffer.byteLength(CSS))],
		["content-security-policy", ENUMERATED_WEB_UI_CSP],
		["content-type", "text/css; charset=utf-8"],
		["etag", `W/"${FIXED_MTIME_MS}-${Buffer.byteLength(CSS)}"`],
		["permissions-policy", "camera=(), microphone=(), geolocation=()"],
		["referrer-policy", "no-referrer"],
		["vary", "Accept-Encoding"],
		["x-content-type-options", "nosniff"],
		["x-frame-options", "DENY"],
		["x-robots-tag", "noindex, nofollow, noarchive, nosnippet, noimageindex"],
	];
}

/** The literal header set of an identity CSS range response over HTTP, for the given Content-Range. */
function identityCssRangeEntries(contentRange: string): Array<[string, string]> {
	return [
		["accept-ranges", "bytes"],
		["cache-control", "public, max-age=31536000, immutable"],
		["content-range", contentRange],
		["content-security-policy", ENUMERATED_WEB_UI_CSP],
		["content-type", "text/css; charset=utf-8"],
		["etag", `W/"${FIXED_MTIME_MS}-${Buffer.byteLength(CSS)}"`],
		["permissions-policy", "camera=(), microphone=(), geolocation=()"],
		["referrer-policy", "no-referrer"],
		["vary", "Accept-Encoding"],
		["x-content-type-options", "nosniff"],
		["x-frame-options", "DENY"],
		["x-robots-tag", "noindex, nofollow, noarchive, nosnippet, noimageindex"],
	];
}

describe("webStaticPlugin boot-enumerated routes: prebuilt header sets", () => {
	test("pins the identity 200 header set over HTTP", async () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });
		utimesSync(join(root, "assets", "app-Q1W2E3.css"), FIXED_MTIME, FIXED_MTIME);
		const handler = enumeratedHandler(buildWebStaticRoutes(root), "/assets/app-Q1W2E3.css");

		const response = handler(new Request("http://localhost/assets/app-Q1W2E3.css"));

		expect(response?.status).toBe(200);
		expect([...(response?.headers.entries() ?? [])]).toEqual(identityCssEntries());
		expect(await response?.text()).toBe(CSS);
	});

	test("pins the brotli 200 header set over HTTPS", () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });
		utimesSync(join(root, "assets", "app-Q1W2E3.css.br"), FIXED_MTIME, FIXED_MTIME);
		const handler = enumeratedHandler(buildWebStaticRoutes(root), "/assets/app-Q1W2E3.css");
		const brSize = statSync(join(root, "assets", "app-Q1W2E3.css.br")).size;

		const response = handler(new Request("https://localhost/assets/app-Q1W2E3.css", { headers: { "Accept-Encoding": "br, gzip" } }));

		expect(response?.status).toBe(200);
		expect([...(response?.headers.entries() ?? [])]).toEqual([
			["accept-ranges", "bytes"],
			["cache-control", "public, max-age=31536000, immutable"],
			["content-encoding", "br"],
			["content-length", String(brSize)],
			["content-security-policy", ENUMERATED_WEB_UI_CSP],
			["content-type", "text/css; charset=utf-8"],
			["etag", `W/"${FIXED_MTIME_MS}-${brSize}-br"`],
			["permissions-policy", "camera=(), microphone=(), geolocation=()"],
			["referrer-policy", "no-referrer"],
			["strict-transport-security", "max-age=31536000"],
			["vary", "Accept-Encoding"],
			["x-content-type-options", "nosniff"],
			["x-frame-options", "DENY"],
			["x-robots-tag", "noindex, nofollow, noarchive, nosnippet, noimageindex"],
		]);
	});

	test("pins the gzip 304 header set over HTTPS", async () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });
		utimesSync(join(root, "assets", "app-Q1W2E3.css.gz"), FIXED_MTIME, FIXED_MTIME);
		const handler = enumeratedHandler(buildWebStaticRoutes(root), "/assets/app-Q1W2E3.css");
		const gzSize = statSync(join(root, "assets", "app-Q1W2E3.css.gz")).size;
		const gzEtag = `W/"${FIXED_MTIME_MS}-${gzSize}-gzip"`;

		const response = handler(
			new Request("https://localhost/assets/app-Q1W2E3.css", { headers: { "Accept-Encoding": "gzip", "If-None-Match": gzEtag } }),
		);

		expect(response?.status).toBe(304);
		expect([...(response?.headers.entries() ?? [])]).toEqual([
			["cache-control", "public, max-age=31536000, immutable"],
			["content-encoding", "gzip"],
			["content-security-policy", ENUMERATED_WEB_UI_CSP],
			["etag", gzEtag],
			["permissions-policy", "camera=(), microphone=(), geolocation=()"],
			["referrer-policy", "no-referrer"],
			["strict-transport-security", "max-age=31536000"],
			["vary", "Accept-Encoding"],
			["x-content-type-options", "nosniff"],
			["x-frame-options", "DENY"],
			["x-robots-tag", "noindex, nofollow, noarchive, nosnippet, noimageindex"],
		]);
		expect(await response?.text()).toBe("");
	});

	test("serves every request from an independent clone of the memoized representation", async () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });
		utimesSync(join(root, "assets", "app-Q1W2E3.css"), FIXED_MTIME, FIXED_MTIME);
		const handler = enumeratedHandler(buildWebStaticRoutes(root), "/assets/app-Q1W2E3.css");
		const etag = `W/"${FIXED_MTIME_MS}-${Buffer.byteLength(CSS)}"`;

		const first = handler(new Request("http://localhost/assets/app-Q1W2E3.css"));
		const second = handler(new Request("http://localhost/assets/app-Q1W2E3.css"));
		// A clone per request: mutating one response's headers must not reach the next.
		first?.headers.set("ETag", '"mutated"');
		expect(second?.headers.get("ETag")).toBe(etag);
		// Two bodies readable at once - an uncloned shared body fails the second read.
		const [firstBody, secondBody] = await Promise.all([first?.text(), second?.text()]);
		expect(firstBody).toBe(CSS);
		expect(secondBody).toBe(CSS);

		const notModified = () => handler(new Request("http://localhost/assets/app-Q1W2E3.css", { headers: { "If-None-Match": etag } }));
		const firstNotModified = notModified();
		const secondNotModified = notModified();
		firstNotModified?.headers.set("ETag", '"mutated"');
		expect(firstNotModified?.status).toBe(304);
		expect(secondNotModified?.status).toBe(304);
		expect(secondNotModified?.headers.get("ETag")).toBe(etag);
	});

	test("serves HEAD on an enumerated asset with the GET header set", () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });
		utimesSync(join(root, "assets", "app-Q1W2E3.css"), FIXED_MTIME, FIXED_MTIME);
		const handler = enumeratedHandler(buildWebStaticRoutes(root), "/assets/app-Q1W2E3.css");

		const response = handler(new Request("http://localhost/assets/app-Q1W2E3.css", { method: "HEAD" }));

		expect(response?.status).toBe(200);
		expect([...(response?.headers.entries() ?? [])]).toEqual(identityCssEntries());
	});
});

describe("webStaticPlugin boot-enumerated routes: prebuilt range and CSP header sets", () => {
	test("pins the identity range header set and bytes over HTTP", async () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });
		utimesSync(join(root, "assets", "app-Q1W2E3.css"), FIXED_MTIME, FIXED_MTIME);
		const handler = enumeratedHandler(buildWebStaticRoutes(root), "/assets/app-Q1W2E3.css");

		const response = handler(
			new Request("http://localhost/assets/app-Q1W2E3.css", { headers: { "Accept-Encoding": "br", Range: "bytes=0-15" } }),
		);

		expect(response?.status).toBe(206);
		expect([...(response?.headers.entries() ?? [])]).toEqual(identityCssRangeEntries(`bytes 0-15/${Buffer.byteLength(CSS)}`));
		expect(await response?.text()).toBe(CSS.slice(0, 16));
	});

	test("pins the unsatisfiable range header set over HTTP", () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });
		utimesSync(join(root, "assets", "app-Q1W2E3.css"), FIXED_MTIME, FIXED_MTIME);
		const handler = enumeratedHandler(buildWebStaticRoutes(root), "/assets/app-Q1W2E3.css");

		const response = handler(new Request("http://localhost/assets/app-Q1W2E3.css", { headers: { Range: "bytes=99999-" } }));

		expect(response?.status).toBe(416);
		expect([...(response?.headers.entries() ?? [])]).toEqual(identityCssRangeEntries(`bytes */${Buffer.byteLength(CSS)}`));
	});

	test("serves plugin CSP sources on an enumerated asset and drops them when the plugin unregisters", () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });
		utimesSync(join(root, "assets", "app-Q1W2E3.css"), FIXED_MTIME, FIXED_MTIME);
		const handler = enumeratedHandler(buildWebStaticRoutes(root), "/assets/app-Q1W2E3.css");
		const identityEtag = `W/"${FIXED_MTIME_MS}-${Buffer.byteLength(CSS)}"`;

		pluginRegistry.begin({
			id: "org.example.webstaticcsp",
			name: "Web static CSP plugin",
			version: "1.0.0",
			entry: "../../middleware/dist/index.js",
			capabilities: [],
			csp: { "img-src": ["https://images.example.com"] },
		});
		try {
			const withPlugin = handler(new Request("http://localhost/assets/app-Q1W2E3.css"));

			expect(withPlugin?.status).toBe(200);
			expect(withPlugin?.headers.get("ETag")).toBe(identityEtag);
			expect(withPlugin?.headers.get("Content-Security-Policy")).toBe(
				"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://api.dicebear.com https://images.example.com; media-src 'self' blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'",
			);
		} finally {
			pluginRegistry.unregister("org.example.webstaticcsp");
		}

		const after = handler(new Request("http://localhost/assets/app-Q1W2E3.css"));

		expect(after?.status).toBe(200);
		expect(after?.headers.get("ETag")).toBe(identityEtag);
		expect(after?.headers.get("Content-Security-Policy")).toBe(ENUMERATED_WEB_UI_CSP);
	});
});

describe("webStaticPlugin boot-enumerated routes: encoding offers", () => {
	test("serves identity bytes from an enumerated asset when the client only offers deflate", async () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });
		const handler = enumeratedHandler(buildWebStaticRoutes(root), "/assets/app-Q1W2E3.css");

		const response = handler(new Request("http://localhost/assets/app-Q1W2E3.css", { headers: { "Accept-Encoding": "deflate" } }));

		expect(response?.status).toBe(200);
		expect(response?.headers.get("Content-Encoding")).toBeNull();
		expect(await response?.text()).toBe(CSS);
	});

	test("serves the brotli sidecar for a wildcard-only client", async () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });
		const handler = enumeratedHandler(buildWebStaticRoutes(root), "/assets/app-Q1W2E3.css");

		const response = handler(new Request("http://localhost/assets/app-Q1W2E3.css", { headers: { "Accept-Encoding": "*" } }));

		expect(response?.status).toBe(200);
		expect(response?.headers.get("Content-Encoding")).toBe("br");
		const bytes = Buffer.from(await (response?.arrayBuffer() ?? new ArrayBuffer(0)));
		expect(brotliDecompressSync(bytes).toString()).toBe(CSS);
	});

	test("serves identity bytes from an enumerated asset when the wildcard is refused", async () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });
		const handler = enumeratedHandler(buildWebStaticRoutes(root), "/assets/app-Q1W2E3.css");

		const response = handler(new Request("http://localhost/assets/app-Q1W2E3.css", { headers: { "Accept-Encoding": "*;q=0" } }));

		expect(response?.status).toBe(200);
		expect(response?.headers.get("Content-Encoding")).toBeNull();
		expect(await response?.text()).toBe(CSS);
	});

	test("serves brotli through the wildcard when gzip is explicitly refused", async () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });
		const handler = enumeratedHandler(buildWebStaticRoutes(root), "/assets/app-Q1W2E3.css");

		const response = handler(new Request("http://localhost/assets/app-Q1W2E3.css", { headers: { "Accept-Encoding": "gzip;q=0, *" } }));

		expect(response?.status).toBe(200);
		expect(response?.headers.get("Content-Encoding")).toBe("br");
		const bytes = Buffer.from(await (response?.arrayBuffer() ?? new ArrayBuffer(0)));
		expect(brotliDecompressSync(bytes).toString()).toBe(CSS);
	});
});

describe("webStaticPlugin boot-enumerated routes: ranges and fallback", () => {
	test("serves identity range bytes from an enumerated asset even when brotli is accepted", async () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });
		utimesSync(join(root, "assets", "app-Q1W2E3.css"), FIXED_MTIME, FIXED_MTIME);
		const handler = enumeratedHandler(buildWebStaticRoutes(root), "/assets/app-Q1W2E3.css");

		const response = handler(
			new Request("http://localhost/assets/app-Q1W2E3.css", { headers: { "Accept-Encoding": "br", Range: "bytes=0-15" } }),
		);

		expect(response?.status).toBe(206);
		expect(response?.headers.get("Content-Encoding")).toBeNull();
		expect(response?.headers.get("ETag")).toBe(`W/"${FIXED_MTIME_MS}-${Buffer.byteLength(CSS)}"`);
		expect(response?.headers.get("Content-Range")).toBe(`bytes 0-15/${Buffer.byteLength(CSS)}`);
		expect(await response?.text()).toBe(CSS.slice(0, 16));
	});

	test("yields to the wildcard when the web root changed since enumeration", () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });
		const handler = enumeratedHandler(buildWebStaticRoutes(root), "/assets/app-Q1W2E3.css");
		const replacementRoot = seedWebRoot();
		env.APP_WEB_DIST = replacementRoot;

		try {
			const result = handler(new Request("http://localhost/assets/app-Q1W2E3.css"));

			expect(result).toBeUndefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("serves enumerated assets over HTTP with range, revalidation and SPA fallback intact", async () => {
		const root = seedAsset("app-Q1W2E3.css", CSS, { br: true, gzip: true });
		const routes = buildWebStaticRoutes(root);
		const fallbackApp = testApp();
		const server = Bun.serve({
			port: 0,
			websocket: {},
			routes,
			fetch: (request) => fallbackApp.handle(request),
		});

		try {
			const baseUrl = `http://127.0.0.1:${server.port}`;

			const ranged = await fetch(`${baseUrl}/assets/app-Q1W2E3.css`, { headers: { Range: "bytes=0-15", "Accept-Encoding": "br" } });
			expect(ranged.status).toBe(206);
			expect(await ranged.text()).toBe(CSS.slice(0, 16));

			const encoded = await fetch(`${baseUrl}/assets/app-Q1W2E3.css`, { headers: { "Accept-Encoding": "gzip" } });
			expect(encoded.headers.get("ETag")).toContain('-gzip"');
			// fetch transparently decompresses; the decoded body is the original CSS.
			expect(await encoded.text()).toBe(CSS);

			const revalidated = await fetch(`${baseUrl}/assets/app-Q1W2E3.css`, {
				headers: { "Accept-Encoding": "gzip", "If-None-Match": encoded.headers.get("ETag") ?? "" },
			});
			expect(revalidated.status).toBe(304);

			const spa = await fetch(`${baseUrl}/setup`);
			expect(spa.status).toBe(200);
			expect(await spa.text()).toContain("ReelVault SPA");

			const posted = await fetch(`${baseUrl}/assets/app-Q1W2E3.css`, { method: "POST" });
			expect(posted.status).toBe(404);
		} finally {
			await server.stop(true);
		}
	});
});
