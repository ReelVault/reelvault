import { expect, test } from "bun:test";
import { tmpdir } from "node:os";

import { Elysia } from "elysia";

import { responseCacheMiddleware } from "@/api/middleware/cache/response-cache.middleware";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { cookieSchemeMiddleware } from "@/api/middleware/http/cookie-scheme.middleware";
import { env } from "@/config/env.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { pluginRegistry } from "@/plugins/lifecycle/plugin.registry";
import { DomainError } from "@/utils/errors/domain.errors";

import { securityHeadersMiddleware } from "./security.middleware";

/** Bun.serve hands a host-less HTTP/1.0 request an origin-form `url`; `Request` will not construct one, so shadow it. */
function hostlessRequest(path: string, init?: RequestInit): Request {
	const request = new Request(`http://localhost${path}`, init);
	Object.defineProperty(request, "url", { value: path });

	return request;
}

const NO_INDEX = "noindex, nofollow, noarchive, nosnippet, noimageindex";

test("securityHeadersMiddleware sets default security headers", async () => {
	const app = new Elysia().use(securityHeadersMiddleware).get("/test", () => "hello");

	const res = await app.handle(new Request("http://localhost/test"));

	expect(res.status).toBe(200);
	expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
	expect(res.headers.get("X-Frame-Options")).toBe("DENY");
	expect(res.headers.get("X-Robots-Tag")).toBe(NO_INDEX);
	expect(res.headers.get("Cache-Control")).toBe("no-store");
});

test("carries the anti-indexing header on an OPTIONS answer too", async () => {
	const app = new Elysia().use(securityHeadersMiddleware).options("/test", () => new Response(null, { status: 204 }));

	const res = await app.handle(new Request("http://localhost/test", { method: "OPTIONS" }));

	expect(res.status).toBe(204);
	expect(res.headers.get("X-Robots-Tag")).toBe(NO_INDEX);
});

test("error responses carry the same security headers as a successful response", async () => {
	const app = new Elysia()
		.use(domainErrorsMiddleware)
		.use(securityHeadersMiddleware)
		.get("/probe", ({ query }) => {
			if (query.case === "bad") throw new DomainError("validation", "Invalid input");
			if (query.case === "broken") throw new Error("boom");

			return { ok: true };
		});

	const [ok, badRequest, notFound, serverError] = await Promise.all([
		app.handle(new Request("http://localhost/probe")),
		app.handle(new Request("http://localhost/probe?case=bad")),
		app.handle(new Request("http://localhost/missing")),
		app.handle(new Request("http://localhost/probe?case=broken")),
	]);

	expect([ok.status, badRequest.status, notFound.status, serverError.status]).toEqual([200, 400, 404, 500]);

	const guardedHeaders = [
		"X-Content-Type-Options",
		"X-Frame-Options",
		"Content-Security-Policy",
		"Referrer-Policy",
		"Permissions-Policy",
		"X-Robots-Tag",
		"Cache-Control",
	] as const;
	const fromOk = guardedHeaders.map((header) => ok.headers.get(header));
	for (const error of [badRequest, notFound, serverError]) {
		expect(guardedHeaders.map((header) => error.headers.get(header))).toEqual(fromOk);
	}
	expect(badRequest.headers.get("X-Content-Type-Options")).toBe("nosniff");
	expect(notFound.headers.get("X-Frame-Options")).toBe("DENY");
	expect(serverError.headers.get("X-Robots-Tag")).toBe(NO_INDEX);
	expect(serverError.headers.get("Cache-Control")).toBe("no-store");
});

test("securityHeadersMiddleware keeps plugin UI assets non-frameable and non-scriptable as documents", async () => {
	const app = new Elysia().use(securityHeadersMiddleware).get("/v1/plugins/ui/:pluginId/*", () => "asset");

	const res = await app.handle(new Request("http://localhost/v1/plugins/ui/org.example.plugin/dist/ui/app.svg"));

	expect(res.headers.get("X-Frame-Options")).toBe("DENY");
	const csp = res.headers.get("Content-Security-Policy") ?? "";
	expect(csp).toContain("script-src 'none'");
	expect(csp).toContain("frame-ancestors 'none'");
	expect(csp).toContain("sandbox");
	expect(csp).not.toContain("frame-ancestors *");
});

test("securityHeadersMiddleware does not overwrite Cache-Control from responseCacheMiddleware", async () => {
	const app = new Elysia()
		.use(securityHeadersMiddleware)
		.use(responseCacheMiddleware)
		.get("/cached", () => ({ data: "cached" }), { cache: { maxAge: 120 } });

	const res = await app.handle(new Request("http://localhost/cached"));

	expect(res.status).toBe(200);
	expect(res.headers.get("Cache-Control")).toBe("public, max-age=120");
});

test("securityHeadersMiddleware replaces a cacheable Cache-Control with no-store on error responses", async () => {
	const app = new Elysia()
		.use(securityHeadersMiddleware)
		.use(responseCacheMiddleware)
		.get(
			"/error-cached",
			({ set }) => {
				set.status = 500;
				set.headers["Cache-Control"] = "public, max-age=120";

				return { error: "failed" };
			},
			{ cache: { maxAge: 120 } },
		);

	const res = await app.handle(new Request("http://localhost/error-cached"));

	expect(res.status).toBe(500);
	expect(res.headers.get("Cache-Control")).toBe("no-store");
});

test("securityHeadersMiddleware adds plugin-declared CSP sources to the web UI policy", async () => {
	const app = new Elysia().use(securityHeadersMiddleware).get("/test", () => "hello");
	const previousDist = env.APP_WEB_DIST;
	env.APP_WEB_DIST = tmpdir();

	try {
		pluginRegistry.begin({
			id: "org.example.csp",
			name: "CSP plugin",
			version: "1.0.0",
			entry: "../../middleware/dist/index.js",
			capabilities: [],
			csp: { "img-src": ["https://images.example.com"] },
		});

		const res = await app.handle(new Request("http://localhost/test"));

		const csp = res.headers.get("Content-Security-Policy") ?? "";
		expect(csp).toContain("img-src 'self' data: blob: https://api.dicebear.com https://images.example.com");
	} finally {
		pluginRegistry.unregister("org.example.csp");
		env.APP_WEB_DIST = previousDist;
	}
});

test("securityHeadersMiddleware lets the web UI load the Cast sender script only while casting is on", async () => {
	const app = new Elysia().use(securityHeadersMiddleware).get("/test", () => "hello");
	const previousDist = env.APP_WEB_DIST;
	env.APP_WEB_DIST = tmpdir();

	try {
		systemSettingsStore.setRuntimeValue("cast.enabled", false);
		const off = await app.handle(new Request("http://localhost/test"));
		systemSettingsStore.setRuntimeValue("cast.enabled", true);
		const on = await app.handle(new Request("http://localhost/test"));

		expect(off.headers.get("Content-Security-Policy")).toContain("script-src 'self';");
		expect(on.headers.get("Content-Security-Policy")).toContain("script-src 'self' https://www.gstatic.com;");
	} finally {
		systemSettingsStore.setRuntimeValue("cast.enabled", false);
		env.APP_WEB_DIST = previousDist;
	}
});

test("sends Strict-Transport-Security over HTTPS only, and ignores a forwarded scheme nobody vouches for", async () => {
	const app = new Elysia().use(securityHeadersMiddleware).get("/test", () => "hello");

	const [secure, plain, spoofed] = await Promise.all([
		app.handle(new Request("https://media.example.com/test")),
		app.handle(new Request("http://localhost/test")),
		app.handle(new Request("http://localhost/test", { headers: { "x-forwarded-proto": "https" } })),
	]);

	expect(secure.headers.get("Strict-Transport-Security")).toBe("max-age=31536000");
	expect(plain.headers.get("Strict-Transport-Security")).toBeNull();
	expect(spoofed.headers.get("Strict-Transport-Security")).toBeNull();
});

test("APP_HSTS_MAX_AGE overrides the HSTS lifetime and zero turns the header off", async () => {
	const app = new Elysia().use(securityHeadersMiddleware).get("/test", () => "hello");
	const previous = env.APP_HSTS_MAX_AGE;
	try {
		env.APP_HSTS_MAX_AGE = 60;
		const custom = await app.handle(new Request("https://media.example.com/test"));
		expect(custom.headers.get("Strict-Transport-Security")).toBe("max-age=60");

		env.APP_HSTS_MAX_AGE = 0;
		const off = await app.handle(new Request("https://media.example.com/test"));
		expect(off.headers.get("Strict-Transport-Security")).toBeNull();
	} finally {
		env.APP_HSTS_MAX_AGE = previous;
	}
});

test("returns the body and security headers for a request without a Host header", async () => {
	const app = new Elysia()
		.use(cookieSchemeMiddleware)
		.use(domainErrorsMiddleware)
		.use(securityHeadersMiddleware)
		.get("/v1/health", () => ({ status: "ok" }));

	const res = await app.handle(hostlessRequest("/v1/health", { headers: { cookie: "theme=dark" } }));

	expect(res.status).toBe(200);
	expect(await res.json()).toEqual({ status: "ok" });
	expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
	expect(res.headers.get("X-Frame-Options")).toBe("DENY");
	expect(res.headers.get("Cache-Control")).toBe("no-store");
	expect(res.headers.get("Strict-Transport-Security")).toBeNull();
});

test("keeps a validation error in the envelope for a request without a Host header", async () => {
	const app = new Elysia()
		.use(cookieSchemeMiddleware)
		.use(domainErrorsMiddleware)
		.use(securityHeadersMiddleware)
		.get("/v1/health", () => {
			throw new DomainError("validation", "Invalid input");
		});

	const res = await app.handle(hostlessRequest("/v1/health"));

	expect(res.status).toBe(400);
	expect(await res.json()).toMatchObject({ statusCode: 400, code: "validation" });
	expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
	expect(res.headers.get("Strict-Transport-Security")).toBeNull();
});
