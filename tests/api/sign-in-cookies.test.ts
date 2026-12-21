import { beforeEach, describe, expect, test } from "bun:test";

import { createHttpApp } from "@/api/http-app.factory";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { auth } from "@/integrations/better-auth/better-auth.config";

import { prepareSecuritySuite } from "../security/security.helper";

// The session cookie follows the scheme of each request: the unprefixed cookie without `Secure` over plain HTTP
// from a LAN address, the `__Secure-` cookie with `Secure` over HTTPS. The cookie jar below keeps only what a
// browser on that scheme keeps, so a cookie with the prefix or the flag is dropped over plain HTTP.
// Better Auth writes to the shared test database, so each case signs up its own account.
prepareSecuritySuite();

const app = createHttpApp();

const LAN_ORIGIN = "http://192.168.1.20:3030";
const HTTPS_ORIGIN = "https://rv.lan";
const PASSWORD = "lan-sign-in-password";

let email = "";

type CookieJar = Map<string, string>;

/** Stores the `Set-Cookie` values a browser on this scheme keeps: `Secure` cookies and `__Secure-` names need HTTPS. */
function storeSetCookies(jar: CookieJar, response: Response, https: boolean): void {
	for (const setCookie of response.headers.getSetCookie()) {
		const [pair = "", ...attributes] = setCookie.split(";").map((part) => part.trim());
		const separator = pair.indexOf("=");
		const name = pair.slice(0, separator);
		const secure = attributes.some((attribute) => attribute.toLowerCase() === "secure");
		if (!https && (secure || name.startsWith("__Secure-"))) continue;

		jar.set(name, pair.slice(separator + 1));
	}
}

interface Call {
	origin: string;
	path: string;
	method?: string;
	body?: unknown;
	jar?: CookieJar;
}

async function call({ origin, path, method = "GET", body, jar }: Call): Promise<Response> {
	const headers = new Headers({ origin });
	if (jar && jar.size > 0) headers.set("cookie", [...jar].map(([name, value]) => `${name}=${value}`).join("; "));
	const init: RequestInit = { method, headers };
	if (body !== undefined) {
		const payload = JSON.stringify(body);
		headers.set("content-type", "application/json");
		headers.set("content-length", String(Buffer.byteLength(payload)));
		init.body = payload;
	}

	return await app.handle(new Request(`${origin}${path}`, init));
}

async function signIn(origin: string): Promise<Response> {
	return await call({ origin, path: "/v1/auth/login", method: "POST", body: { email, password: PASSWORD } });
}

beforeEach(async () => {
	email = `sign-in-${crypto.randomUUID()}@example.com`;
	await betterAuthApi.signUpEmail({ name: "LAN Sign-in", email, password: PASSWORD });
});

describe("sign-in cookies follow the request scheme", () => {
	test("a session signed in over plain HTTP from a LAN address authenticates the next request", async () => {
		const jar: CookieJar = new Map();
		const signedIn = await signIn(LAN_ORIGIN);
		expect(signedIn.status).toBe(200);
		const plainCookie = signedIn.headers.getSetCookie().find((value) => value.startsWith("better-auth.session_token="));
		expect(plainCookie).toContain("HttpOnly");
		expect(plainCookie).toContain("SameSite=Lax");
		expect(plainCookie).not.toContain("Secure");
		storeSetCookies(jar, signedIn, false);
		expect([...jar.keys()]).toContain("better-auth.session_token");

		const me = await call({ origin: LAN_ORIGIN, path: "/v1/me", jar });

		expect(me.status).toBe(200);
		expect(await me.json()).toMatchObject({ user: { email } });
	});

	test("a session signed in over HTTPS is set under the __Secure- name with the Secure flag", async () => {
		const jar: CookieJar = new Map();
		const signedIn = await signIn(HTTPS_ORIGIN);
		expect(signedIn.status).toBe(200);
		const sessionCookie = signedIn.headers.getSetCookie().find((value) => value.startsWith("__Secure-better-auth.session_token="));
		expect(sessionCookie?.split("; ")).toContain("Secure");
		expect(sessionCookie).toContain("HttpOnly");
		expect(sessionCookie).toContain("SameSite=Lax");
		storeSetCookies(jar, signedIn, true);

		const me = await call({ origin: HTTPS_ORIGIN, path: "/v1/me", jar });

		expect(me.status).toBe(200);
		expect(await me.json()).toMatchObject({ user: { email } });
	});

	test("a plain session cookie signed in over HTTP does not authenticate a request over HTTPS", async () => {
		const jar: CookieJar = new Map();
		storeSetCookies(jar, await signIn(LAN_ORIGIN), false);
		expect([...jar.keys()]).toContain("better-auth.session_token");

		const me = await call({ origin: HTTPS_ORIGIN, path: "/v1/me", jar });

		expect(me.status).toBe(401);
	});

	test("Better Auth names its session cookie with the __Secure- prefix in the server configuration", async () => {
		const ctx = await auth.$context;

		expect(ctx.authCookies.sessionToken.name).toBe("__Secure-better-auth.session_token");
	});

	test("a profile selected over plain HTTP is stored by the browser and carried to the next request", async () => {
		const jar: CookieJar = new Map();
		storeSetCookies(jar, await signIn(LAN_ORIGIN), false);
		const listed = await call({ origin: LAN_ORIGIN, path: "/v1/me/profiles", jar });
		const [profile] = (await listed.json()).data;

		const switched = await call({
			origin: LAN_ORIGIN,
			path: "/v1/me/sessions/current",
			method: "PATCH",
			body: { profileId: profile.id },
			jar,
		});
		expect(switched.status).toBe(200);
		storeSetCookies(jar, switched, false);

		const me = await call({ origin: LAN_ORIGIN, path: "/v1/me", jar });
		expect(await me.json()).toMatchObject({ profile: { id: profile.id } });
	});
});
