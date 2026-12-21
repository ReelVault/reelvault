import { afterAll, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { createHttpApp } from "@/api/http-app.factory";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { invalidateSessionCache } from "@/integrations/better-auth/better-auth.session-cache";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";

import { createLiveAccount } from "../helpers/live-server.helper";
import { listApiRoutes, prepareSecuritySuite } from "./security.helper";

// A real Better Auth signed session cookie through createHttpApp, so the cookie
// parsing, signature verification and session cache are exercised on every read.
prepareSecuritySuite();

const BASE_ORIGIN = "http://localhost:3030";
const MAX_AGE_ZERO = /^max-age=0$/i;
const STREAMING_READ_ROUTE = /\/(events|stream|playlist|segments?|hls)(\/|$)/;
const app = createHttpApp();
const accountsToDelete: string[] = [];
const unsubscribers: Array<() => void> = [];

afterAll(async () => {
	for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
	const client = databaseFactory.getClient();
	for (const userId of accountsToDelete.splice(0)) await client.delete(schema.users).where(eq(schema.users.id, userId));
});

type CookieJar = Map<string, string>;

function storeCookies(jar: CookieJar, response: Response): void {
	for (const raw of response.headers.getSetCookie()) {
		const [pair = "", ...attributes] = raw.split(";").map((part) => part.trim());
		const separator = pair.indexOf("=");
		if (separator < 1) continue;
		const name = pair.slice(0, separator);
		const value = pair.slice(separator + 1);
		if (attributes.some((attribute) => MAX_AGE_ZERO.test(attribute))) jar.delete(name);
		else jar.set(name, value);
	}
}

function cookieHeader(jar: CookieJar): string {
	return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

async function request(path: string, jar: CookieJar, init: { method?: string; body?: string } = {}): Promise<Response> {
	const headers = new Headers();
	headers.set("origin", BASE_ORIGIN);
	if (jar.size > 0) headers.set("cookie", cookieHeader(jar));
	if (init.body !== undefined) {
		headers.set("content-type", "application/json");
		headers.set("content-length", String(Buffer.byteLength(init.body)));
	}

	return await app.handle(
		new Request(`${BASE_ORIGIN}${path}`, {
			...(init.method === undefined ? {} : { method: init.method }),
			headers,
			body: init.body ?? null,
		}),
	);
}

test("a real signed admin cookie is accepted across the read routes while a tampered cookie is refused", async () => {
	const account = await createLiveAccount();
	accountsToDelete.push(account.userId);
	const client = databaseFactory.getClient();
	await client.update(schema.users).set({ role: "admin" }).where(eq(schema.users.id, account.userId));
	invalidateSessionCache();
	const jar: CookieJar = new Map();
	for (const part of account.cookie.split(";")) {
		const separator = part.indexOf("=");
		if (separator > 0) jar.set(part.slice(0, separator).trim(), part.slice(separator + 1).trim());
	}
	const [profile] = await profilesRepository.findByUserId(account.userId);
	if (!profile) throw new Error("The live account has no profile");

	const switchResponse = await request("/v1/me/sessions/current", jar, {
		method: "PATCH",
		body: JSON.stringify({ profileId: profile.id }),
	});
	expect(switchResponse.status).toBe(200);
	storeCookies(jar, switchResponse);

	const findings: string[] = [];
	const readRoutes = listApiRoutes().filter(
		(route) => route.method === "GET" && !STREAMING_READ_ROUTE.test(route.template) && !route.template.startsWith("/v1/plugins/ui/"),
	);
	for (const route of readRoutes) {
		clearRateLimitBuckets();
		const response = await request(route.path, jar);
		const reportedHealth = (route.template === "/v1/health/" || route.template === "/v1/health/ready") && response.status === 503;
		if (response.status === 401 || (response.status >= 500 && !reportedHealth)) {
			findings.push(`${route.method} ${route.template} -> ${response.status} ${(await response.text()).slice(0, 120)}`);
		}
	}
	expect(findings).toEqual([]);

	const sessionCookieName = [...jar.keys()].find((name) => name.includes("session_token"));
	if (!sessionCookieName) throw new Error("The real session cookie was not stored");
	const tampered: CookieJar = new Map(jar);
	const token = tampered.get(sessionCookieName) ?? "";
	tampered.set(sessionCookieName, `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`);

	const refused = await request("/v1/me", tampered);

	expect(refused.status).toBe(401);
	expect(await refused.json()).toMatchObject({ code: "auth.session_invalid" });
}, 60_000);
