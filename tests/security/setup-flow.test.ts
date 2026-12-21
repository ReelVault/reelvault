import { expect, test } from "bun:test";

import { createHttpApp } from "@/api/http-app.factory";
import { env } from "@/config/env.config";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";

import { prepareSecuritySuite } from "./security.helper";

// The first-run setup flow over the real HTTP app with a real Better Auth
// account and session: empty server, setup refusal, administrator, login, profile.
prepareSecuritySuite();

const BASE_URL = "http://localhost:3030";
const ORIGIN = "http://localhost:3030";
const TEST_TOKEN = "setup-flow-token-0123456789abcdef";
const ADMIN = { name: "Setup Admin", email: "setup-flow@example.com", password: "setup-flow-password" };
const MAX_AGE_ZERO = /^max-age=0$/i;

type CookieJar = Map<string, string>;

function applyCookies(jar: CookieJar, response: Response): void {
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

async function call(
	app: ReturnType<typeof createHttpApp>,
	path: string,
	options: { method?: string; body?: unknown; jar?: CookieJar; headers?: Record<string, string> } = {},
): Promise<Response> {
	const headers = new Headers({ origin: ORIGIN, ...options.headers });
	if (options.jar && options.jar.size > 0) {
		headers.set("cookie", [...options.jar].map(([name, value]) => `${name}=${value}`).join("; "));
	}
	let body: string | undefined;
	if (options.body !== undefined) {
		body = JSON.stringify(options.body);
		headers.set("content-type", "application/json");
		headers.set("content-length", String(Buffer.byteLength(body)));
	}

	return await app.handle(new Request(`${BASE_URL}${path}`, { method: options.method ?? "GET", headers, body: body ?? null }));
}

test("an empty server completes first-run setup, signs the administrator in and opens the app", async () => {
	const previousTokenEnabled = env.SETUP_TOKEN_ENABLED;
	const previousToken = env.SETUP_TOKEN;
	const client = databaseFactory.getClient();
	await client.delete(schema.users);
	env.SETUP_TOKEN_ENABLED = "true";
	env.SETUP_TOKEN = TEST_TOKEN;
	const app = createHttpApp();

	try {
		const initial = await call(app, "/v1/setup");
		expect(initial.status).toBe(200);
		expect(await initial.json()).toMatchObject({ required: true, next: "setup" });

		const refused = await call(app, "/v1/setup", {
			method: "POST",
			headers: { "x-setup-token": "wrong-token-0123456789abcdef" },
			body: ADMIN,
		});
		expect(refused.status).toBe(403);
		expect(await refused.json()).toMatchObject({ code: "auth.setup_token_invalid" });
		expect(await (await call(app, "/v1/setup")).json()).toMatchObject({ required: true });

		const created = await call(app, "/v1/setup", {
			method: "POST",
			headers: { "x-setup-token": TEST_TOKEN },
			body: ADMIN,
		});
		expect(created.status).toBe(200);
		expect(await created.json()).toMatchObject({ user: { email: ADMIN.email } });

		const jar: CookieJar = new Map();
		const login = await call(app, "/v1/auth/login", { method: "POST", body: { email: ADMIN.email, password: ADMIN.password } });
		expect(login.status).toBe(200);
		applyCookies(jar, login);

		const me = await call(app, "/v1/me", { jar });
		expect(me.status).toBe(200);
		expect(await me.json()).toMatchObject({ user: { email: ADMIN.email, role: "admin" } });

		const profilesResponse = await call(app, "/v1/me/profiles", { jar });
		expect(profilesResponse.status).toBe(200);
		const profiles = (await profilesResponse.json()) as { data: Array<{ id: string; name: string }> };
		const profile = profiles.data[0];
		if (!profile) throw new Error("Setup did not create a profile");

		const switched = await call(app, "/v1/me/sessions/current", {
			method: "PATCH",
			jar,
			body: { profileId: profile.id },
		});
		expect(switched.status).toBe(200);
		applyCookies(jar, switched);

		const settled = await call(app, "/v1/setup", { jar });
		expect(settled.status).toBe(200);
		expect(await settled.json()).toMatchObject({ required: false, next: "app" });
	} finally {
		env.SETUP_TOKEN_ENABLED = previousTokenEnabled;
		env.SETUP_TOKEN = previousToken;
		await client.delete(schema.users);
	}
}, 30_000);
