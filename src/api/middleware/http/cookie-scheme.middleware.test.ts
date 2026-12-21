import { afterEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { env } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";

import { cookieSchemeMiddleware } from "./cookie-scheme.middleware";

const COOKIE = "better-auth.session_token=abc123token; current_profile_id=profile-1";
const ADAPTED_COOKIE = "__Secure-better-auth.session_token=abc123token; current_profile_id=profile-1";

const originalAppSecure = env.APP_SECURE;
const originalSecureCookies = serverConfig.auth.secureCookies;

afterEach(() => {
	env.APP_SECURE = originalAppSecure;
	serverConfig.auth.secureCookies = originalSecureCookies;
});

/** Better Auth issues `__Secure-` cookies; this client is plain HTTP, so the schemes mismatch. */
function useHttpMismatch(): void {
	env.APP_SECURE = "false";
	serverConfig.auth.secureCookies = true;
}

function useHttpsMatch(): void {
	env.APP_SECURE = undefined;
	serverConfig.auth.secureCookies = true;
}

function echoCookie({ request }: { request: Request }): { cookie: string | null } {
	return { cookie: request.headers.get("cookie") };
}

const app = new Elysia()
	.use(cookieSchemeMiddleware)
	.get("/v1/images/cache/poster.webp", echoCookie)
	.post("/v1/images/cache/poster.webp", echoCookie)
	.get("/v1/announcement", echoCookie)
	.get("/v1/server", echoCookie)
	.get("/v1/server/capabilities", echoCookie)
	.get("/v1/health", echoCookie)
	.get("/v1/health/", echoCookie)
	.get("/v1/health/live", echoCookie)
	.get("/v1/health/ready", echoCookie)
	.get("/assets/index-abc123.js", echoCookie)
	.get("/v1/plugins/ui/org.example.x/dist/ui/index.js", echoCookie)
	.get("/v1/plugins/ui/manifest", echoCookie)
	.get("/v1/me", echoCookie)
	.post("/v1/me", echoCookie)
	.get("/v1/images/cache/poster-response.webp", () => {
		return new Response(JSON.stringify({ cookie: "poster" }), {
			headers: { "content-type": "application/json", "set-cookie": "__Secure-better-auth.session_token=tok; Path=/; Secure; HttpOnly" },
		});
	});

async function cookieSeenByHandler(method: string, path: string, baseUrl = "http://localhost"): Promise<string | null> {
	const response = await app.handle(new Request(`${baseUrl}${path}`, { method, headers: { cookie: COOKIE } }));
	expect(response.status).toBe(200);

	return (await response.json()).cookie as string | null;
}

test.each([
	["image asset", "GET", "/v1/images/cache/poster.webp"],
	["announcement", "GET", "/v1/announcement"],
	["server state", "GET", "/v1/server"],
	["server capabilities", "GET", "/v1/server/capabilities"],
	["cached health summary", "GET", "/v1/health"],
	["cached health summary with a trailing slash", "GET", "/v1/health/"],
	["web asset", "GET", "/assets/index-abc123.js"],
	["plugin UI asset", "GET", "/v1/plugins/ui/org.example.x/dist/ui/index.js"],
])("a public %s GET reaches its handler with the unadapted cookie header over HTTP", async (_label, method, path) => {
	useHttpMismatch();

	expect(await cookieSeenByHandler(method, path)).toBe(COOKIE);
});

test.each([
	["authenticated resource", "GET", "/v1/me"],
	["plugin UI manifest", "GET", "/v1/plugins/ui/manifest"],
	["fresh health diagnostics", "GET", "/v1/health?fresh=true"],
	["health liveness probe", "GET", "/v1/health/live"],
	["health readiness probe", "GET", "/v1/health/ready"],
	["authenticated write", "POST", "/v1/me"],
	["image deletion", "POST", "/v1/images/cache/poster.webp"],
])("a %s request reaches its handler with the cookie header adapted for HTTP", async (_label, method, path) => {
	useHttpMismatch();

	expect(await cookieSeenByHandler(method, path)).toBe(ADAPTED_COOKIE);
});

test.each([
	["image asset", "GET", "/v1/images/cache/poster.webp"],
	["authenticated resource", "GET", "/v1/me"],
])("a %s GET over HTTPS reaches its handler with the cookie header untouched", async (_label, method, path) => {
	useHttpsMatch();

	expect(await cookieSeenByHandler(method, path, "https://localhost")).toBe(COOKIE);
});

test("a public image response still carries its session cookie rewritten for HTTP", async () => {
	useHttpMismatch();

	const response = await app.handle(new Request("http://localhost/v1/images/cache/poster-response.webp", { headers: { cookie: COOKIE } }));

	expect(response.status).toBe(200);
	expect(response.headers.getSetCookie()).toEqual(["better-auth.session_token=tok; Path=/; HttpOnly"]);
});
