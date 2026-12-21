import { afterEach, describe, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cors } from "@elysiajs/cors";
import { Elysia } from "elysia";

import { env } from "@/config/env.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { currentLogContext } from "@/utils/logging/log-context.utils";

import { stubMethod } from "../../tests/helpers/method-stub.helper";
import { createHttpApp, wrapFetchBoundary } from "./http-app.factory";

const NO_INDEX = "noindex, nofollow, noarchive, nosnippet, noimageindex";

afterEach(() => systemSettingsStore.clearRuntimeValues());

function preflight(requestedHeaders: string): Promise<Response> {
	return createHttpApp().handle(
		new Request("http://localhost:3030/v1/auth/register", {
			method: "OPTIONS",
			headers: {
				origin: "http://localhost:5173",
				"access-control-request-method": "POST",
				"access-control-request-headers": requestedHeaders,
			},
		}),
	);
}

describe("cross-origin preflight", () => {
	test("allows the registration invite header from a trusted origin", async () => {
		const response = await preflight("content-type, x-registration-invite");

		expect(response.status).toBe(204);
		expect(response.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
		expect(response.headers.get("access-control-allow-headers")?.split(", ")).toContain("x-registration-invite");
	});

	test("allows credentials on a preflight from a trusted origin", async () => {
		const response = await preflight("content-type");

		expect(response.status).toBe(204);
		expect(response.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
		expect(response.headers.get("access-control-allow-credentials")).toBe("true");
		expect(response.headers.get("access-control-max-age")).toBe("600");
	});

	test("emits the same allow-methods header for the array and joined cors methods forms", async () => {
		const fromFactory = await preflight("content-type");
		const fromArray = await new Elysia()
			.use(cors({ origin: true, methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"] }))
			.get("/v1/auth/register", () => "ok")
			.handle(
				new Request("http://localhost:3030/v1/auth/register", {
					method: "OPTIONS",
					headers: { origin: "http://localhost:5173", "access-control-request-method": "POST" },
				}),
			);

		expect(fromFactory.headers.get("access-control-allow-methods")).toBe("GET, POST, PUT, DELETE, PATCH, OPTIONS");
		expect(fromArray.headers.get("access-control-allow-methods")).toBe("GET, POST, PUT, DELETE, PATCH, OPTIONS");
	});

	test("exposes Content-Disposition to trusted cross-origin readers", async () => {
		const response = await createHttpApp().handle(
			new Request("http://localhost:3030/v1/server", { headers: { origin: "http://localhost:5173" } }),
		);

		expect(response.headers.get("access-control-expose-headers")?.split(", ")).toContain("Content-Disposition");
	});

	test("allows credentials on a response from a trusted origin", async () => {
		const response = await createHttpApp().handle(
			new Request("http://localhost:3030/v1/server", { headers: { origin: "http://localhost:5173" } }),
		);

		expect(response.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
		expect(response.headers.get("access-control-allow-credentials")).toBe("true");
	});

	test("answers a plugin UI asset preflight from an untrusted origin with wildcard CORS and no credentials", async () => {
		const response = await createHttpApp().handle(
			new Request("http://localhost:3030/v1/plugins/ui/org.example.x/dist/ui/app.js", {
				method: "OPTIONS",
				headers: {
					origin: "https://evil.example",
					"access-control-request-method": "GET",
					"access-control-request-headers": "authorization, x-api-key",
				},
			}),
		);

		expect(response.status).toBe(204);
		expect(response.headers.get("access-control-allow-origin")).toBe("*");
		expect(response.headers.get("access-control-allow-credentials")).toBeNull();
		expect(response.headers.get("access-control-allow-headers")).toBe("authorization, x-api-key");
	});

	test("keeps the plugin UI manifest preflight on the trusted-origin allowlist", async () => {
		const response = await createHttpApp().handle(
			new Request("http://localhost:3030/v1/plugins/ui/manifest", {
				method: "OPTIONS",
				headers: { origin: "https://evil.example", "access-control-request-method": "GET" },
			}),
		);

		expect(response.headers.get("access-control-allow-origin")).toBeNull();
	});

	test("keeps credentials on a plugin UI asset preflight from a trusted origin", async () => {
		const response = await createHttpApp().handle(
			new Request("http://localhost:3030/v1/plugins/ui/org.example.x/dist/ui/app.js", {
				method: "OPTIONS",
				headers: { origin: "http://localhost:5173", "access-control-request-method": "GET" },
			}),
		);

		expect(response.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
		expect(response.headers.get("access-control-allow-credentials")).toBe("true");
	});
});

describe("cast receiver access", () => {
	function preflightFrom(path: string, origin = "https://receiver.example"): Promise<Response> {
		return createHttpApp().handle(
			new Request(`http://localhost:3030${path}`, {
				method: "OPTIONS",
				headers: { origin, "access-control-request-method": "GET" },
			}),
		);
	}

	test("lets a cast receiver on any origin read a cast stream but no other route", async () => {
		const cast = await preflightFrom("/v1/playback-sessions/session-1/cast/link-1/playlist");
		const other = await preflightFrom("/v1/playback-sessions/session-1/playlist");

		expect(cast.headers.get("access-control-allow-origin")).toBe("https://receiver.example");
		expect(other.headers.get("access-control-allow-origin")).toBeNull();
	});

	test("answers a cast playlist preflight from any origin without allowing credentials", async () => {
		const response = await preflightFrom("/v1/playback-sessions/session-1/cast/link-1/playlist", "https://evil.example.com");

		expect(response.status).toBe(204);
		expect(response.headers.get("access-control-allow-origin")).toBe("https://evil.example.com");
		expect(response.headers.get("access-control-allow-credentials")).toBeNull();
	});

	test("answers a cast segment preflight from any origin without allowing credentials", async () => {
		const response = await preflightFrom("/v1/playback-sessions/session-1/cast/link-1/segments/seg_5.m4s", "https://evil.example.com");

		expect(response.status).toBe(204);
		expect(response.headers.get("access-control-allow-origin")).toBe("https://evil.example.com");
		expect(response.headers.get("access-control-allow-credentials")).toBeNull();
	});

	test("answers a cast playlist request from any origin without allowing credentials", async () => {
		const response = await createHttpApp().handle(
			new Request("http://localhost:3030/v1/playback-sessions/session-1/cast/link-1/playlist", {
				headers: { origin: "https://evil.example.com" },
			}),
		);

		expect(response.headers.get("access-control-allow-origin")).toBe("https://evil.example.com");
		expect(response.headers.get("access-control-allow-credentials")).toBeNull();
	});

	test("answers a cast segment request from any origin without allowing credentials", async () => {
		const response = await createHttpApp().handle(
			new Request("http://localhost:3030/v1/playback-sessions/session-1/cast/link-1/segments/seg_5.m4s", {
				headers: { origin: "https://evil.example.com" },
			}),
		);

		expect(response.headers.get("access-control-allow-origin")).toBe("https://evil.example.com");
		expect(response.headers.get("access-control-allow-credentials")).toBeNull();
	});

	test("answers a cast preflight without a Host header", async () => {
		const request = new Request("http://localhost:3030/v1/playback-sessions/session-1/cast/link-1/playlist", {
			method: "OPTIONS",
			headers: { origin: "https://receiver.example", "access-control-request-method": "GET" },
		});
		// Bun.serve hands a host-less HTTP/1.0 request an origin-form `url`; `Request` will not construct one.
		Object.defineProperty(request, "url", { value: "/v1/playback-sessions/session-1/cast/link-1/playlist" });

		const response = await createHttpApp().handle(request);

		expect(response.status).toBe(204);
		expect(response.headers.get("access-control-allow-origin")).toBe("https://receiver.example");
	});
});

describe("realtime websocket transport", () => {
	test("passes the realtime socket bounds to the Bun server it starts", () => {
		// Elysia drops ws options declared on the route, so the only way to prove the
		// bounds reach Bun is to capture the serve config at listen time.
		let captured: { websocket?: Record<string, unknown> } | undefined;
		const stub = stubMethod(Bun, "serve", (options) => {
			captured = options;
			return { port: 0, stop: () => undefined, reload: () => undefined, upgrade: () => true };
		});
		try {
			createHttpApp().listen({ port: 0, hostname: "127.0.0.1", maxRequestBodySize: 1024, idleTimeout: 30 }, () => undefined);
		} finally {
			stub.restore();
		}

		expect(captured?.websocket).toMatchObject({
			maxPayloadLength: 16 * 1024,
			backpressureLimit: 8 * 1024 * 1024,
			closeOnBackpressureLimit: true,
		});
	});
});

describe("response cache registration ahead of dedup", () => {
	test("registers the response cache before request dedup in the fixed middleware order", () => {
		const source = readFileSync(new URL("./http-app.factory.ts", import.meta.url), "utf8");
		const registrations = [...source.matchAll(/\.use\((\w+Middleware)\)/g)]
			.map((match) => match[1])
			.filter((name) => name === "responseCacheMiddleware" || name === "requestDedupMiddleware");

		expect(registrations).toEqual(["responseCacheMiddleware", "requestDedupMiddleware"]);
	});
});

describe("error envelopes through the full middleware stack", () => {
	test("an oversized declared body still carries the problem envelope", async () => {
		const response = await createHttpApp().handle(
			new Request("http://localhost:3030/v1/auth/login", {
				method: "POST",
				headers: { "content-type": "application/json", "content-length": String(10 * 1024 * 1024) },
				body: "{}",
			}),
		);

		expect(response.status).toBe(413);
		expect(response.headers.get("content-type")).toBe("application/problem+json");
		expect(await response.json()).toMatchObject({
			statusCode: 413,
			code: "validation.payload_too_large",
			params: { limitBytes: 2 * 1024 * 1024 },
		});
	});

	test("a method mismatch still carries the 404 problem envelope", async () => {
		const response = await createHttpApp().handle(
			new Request("http://localhost:3030/v1/server", { method: "POST", headers: { "x-request-id": "req-404" } }),
		);

		expect(response.status).toBe(404);
		expect(response.headers.get("content-type")).toBe("application/problem+json");
		expect(response.headers.get("x-request-id")).toBe("req-404");
		expect(await response.json()).toMatchObject({ statusCode: 404, code: "not_found", requestId: "req-404" });
	});
});

describe("cross-origin request id headers", () => {
	test("allows a client request id header on preflight and exposes it on responses", async () => {
		const preflightResponse = await preflight("content-type, x-request-id");
		const response = await createHttpApp().handle(
			new Request("http://localhost:3030/v1/server", {
				headers: { origin: "http://localhost:5173", "x-request-id": "client-req-1" },
			}),
		);

		expect(preflightResponse.headers.get("access-control-allow-headers")).toContain("x-request-id");
		expect(response.headers.get("access-control-expose-headers")).toContain("X-Request-Id");
	});
});

describe("host allow-list in the full stack", () => {
	test("refuses a foreign Host header with 421 before the router answers", async () => {
		systemSettingsStore.setRuntimeValue("network.allowedHosts", ["nas.lan"]);

		const response = await createHttpApp().handle(
			new Request("http://localhost:3030/v1/server", { headers: { host: "rebind.example.org:3030" } }),
		);

		expect(response.status).toBe(421);
		expect(response.headers.get("X-Robots-Tag")).toBe(NO_INDEX);
		expect(await response.json()).toMatchObject({ code: "network.host_not_allowed" });
	});

	test("carries CORS headers for a trusted origin on the 421 refusal", async () => {
		systemSettingsStore.setRuntimeValue("network.allowedHosts", ["nas.lan"]);
		systemSettingsStore.setRuntimeValue("network.allowedOrigins", ["https://ui.example.com"]);

		const response = await createHttpApp().handle(
			new Request("http://localhost:3030/v1/server", {
				headers: { host: "rebind.example.org:3030", origin: "https://ui.example.com" },
			}),
		);

		expect(response.status).toBe(421);
		expect(response.headers.get("access-control-allow-origin")).toBe("https://ui.example.com");
		expect(response.headers.get("access-control-allow-credentials")).toBe("true");
		expect(response.headers.get("vary")).toContain("Origin");
	});

	test("keeps the 421 refusal free of CORS approval for an untrusted origin", async () => {
		systemSettingsStore.setRuntimeValue("network.allowedHosts", ["nas.lan"]);

		const response = await createHttpApp().handle(
			new Request("http://localhost:3030/v1/server", {
				headers: { host: "rebind.example.org:3030", origin: "https://evil.example" },
			}),
		);

		expect(response.status).toBe(421);
		expect(response.headers.get("access-control-allow-origin")).toBeNull();
		expect(response.headers.get("vary")).toContain("Origin");
	});
});

describe("search engine indexing", () => {
	const cases: Array<[string, string, RequestInit]> = [
		["API route", "/v1/server", {}],
		["health probe", "/v1/health", {}],
		["error envelope", "/v1/no-such-route", {}],
		["plugin UI asset", "/v1/plugins/ui/org.example.x/dist/ui/app.js", {}],
		["image asset", "/v1/images/poster/missing.jpg", {}],
		["metrics refusal", "/metrics", {}],
		["robots directive", "/robots.txt", {}],
		["OpenAPI UI", "/openapi", {}],
		["OpenAPI document", "/openapi/json", {}],
		[
			"CORS preflight",
			"/v1/auth/register",
			{ method: "OPTIONS", headers: { origin: "http://localhost:5173", "access-control-request-method": "POST" } },
		],
	];

	test.each(cases)("stamps the anti-indexing header on the %s response", async (_label, path, init) => {
		const response = await createHttpApp().handle(new Request(`http://localhost:3030${path}`, init));

		expect(response.headers.get("X-Robots-Tag")).toBe(NO_INDEX);
	});

	/**
	 * Counts writes of the anti-indexing header while one real request runs: the
	 * fetch boundary is the only writer that can rewrite a header the security
	 * middleware already stamped on the response.
	 */
	async function countRobotsTagWrites(path: string, init?: RequestInit): Promise<number> {
		const app = createHttpApp();
		const originalSet = Headers.prototype.set;
		let writes = 0;
		Headers.prototype.set = function (this: Headers, name: string, value: string) {
			if (name === "X-Robots-Tag") writes++;
			return originalSet.call(this, name, value);
		};
		try {
			await app.handle(new Request(`http://localhost:3030${path}`, init));
		} finally {
			Headers.prototype.set = originalSet;
		}

		return writes;
	}

	test("leaves the anti-indexing header a routed response already carries untouched", async () => {
		expect(await countRobotsTagWrites("/v1/server")).toBe(0);
	});

	test("stamps the anti-indexing header on a preflight the security middleware does not reach", async () => {
		const writes = await countRobotsTagWrites("/v1/auth/register", {
			method: "OPTIONS",
			headers: { origin: "http://localhost:5173", "access-control-request-method": "POST" },
		});

		expect(writes).toBe(1);
	});

	test("serves the robots directive at the root before the web wildcard", async () => {
		const response = await createHttpApp().handle(new Request("http://localhost:3030/robots.txt"));

		expect(response.status).toBe(200);
		expect(await response.text()).toBe("User-agent: *\nDisallow: /\n");
	});

	test("stamps the header on the web UI shell served from the bundled dist", async () => {
		const root = mkdtempSync(join(tmpdir(), "reelvault-robots-web-"));
		writeFileSync(join(root, "index.html"), "<!doctype html><html><head></head><body></body></html>");
		const previousDist = env.APP_WEB_DIST;
		env.APP_WEB_DIST = root;

		try {
			const response = await createHttpApp().handle(new Request("http://localhost:3030/"));

			expect(response.status).toBe(200);
			expect(response.headers.get("X-Robots-Tag")).toBe(NO_INDEX);
			expect(await response.text()).toContain("<!doctype html>");
		} finally {
			env.APP_WEB_DIST = previousDist;
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("fetch boundary", () => {
	test("enters the log context once per request, carrying the client request id", async () => {
		const originalRun = AsyncLocalStorage.prototype.run;
		let enters = 0;
		Object.defineProperty(AsyncLocalStorage.prototype, "run", {
			configurable: true,
			writable: true,
			value(this: AsyncLocalStorage<unknown>, store: unknown, callback: () => unknown, ...args: unknown[]): unknown {
				enters++;
				return originalRun.call(this, store, callback, ...args);
			},
		});
		let observed: string | undefined;
		try {
			const boundary = wrapFetchBoundary(() => {
				observed = currentLogContext()?.requestId;
				return new Response("ok");
			});
			await boundary(new Request("http://localhost:3030/v1/server", { headers: { "x-request-id": "client-req-1" } }));
		} finally {
			AsyncLocalStorage.prototype.run = originalRun;
		}

		expect(observed).toBe("client-req-1");
		expect(enters).toBe(1);
	});
});
