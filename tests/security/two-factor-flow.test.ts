import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";

import { createHttpApp } from "@/api/http-app.factory";

import { createLiveAccount } from "../helpers/live-server.helper";
import { prepareSecuritySuite } from "./security.helper";

// Real Better Auth accounts and cookies through the production HTTP app: the
// enrollment, challenge, verification and session cookie wiring of two-factor.
prepareSecuritySuite();

const BASE_URL = "http://localhost:3030";
const ORIGIN = "http://localhost:3030";
const PASSWORD = "live-server-password";
const MAX_AGE_ZERO = /^max-age=0$/i;
const BASE32_PADDING = /=+$/;

type CookieJar = Map<string, string>;

function applyCookies(jar: CookieJar, response: Response): void {
	for (const raw of response.headers.getSetCookie()) {
		const [pair = "", ...attributes] = raw.split(";").map((part) => part.trim());
		const separator = pair.indexOf("=");
		if (separator < 1) continue;
		const name = pair.slice(0, separator);
		const value = pair.slice(separator + 1);
		const expired = attributes.some((attribute) => MAX_AGE_ZERO.test(attribute));
		if (expired) jar.delete(name);
		else jar.set(name, value);
	}
}

function jarFromCookieHeader(cookie: string): CookieJar {
	const jar: CookieJar = new Map();
	for (const pair of cookie.split(";")) {
		const separator = pair.indexOf("=");
		if (separator < 1) continue;
		const name = pair.slice(0, separator).trim();
		if (name) jar.set(name, pair.slice(separator + 1).trim());
	}

	return jar;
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

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32Decode(input: string): Buffer {
	let bits = 0;
	let value = 0;
	const bytes: number[] = [];
	for (const char of input.replace(BASE32_PADDING, "").toUpperCase()) {
		const index = BASE32_ALPHABET.indexOf(char);
		if (index === -1) throw new Error(`Invalid base32 character: ${char}`);
		value = (value << 5) | index;
		bits += 5;
		if (bits >= 8) {
			bytes.push((value >>> (bits - 8)) & 0xff);
			bits -= 8;
		}
	}

	return Buffer.from(bytes);
}

/** RFC 6238 (SHA-1, 6 digits, 30 s) computed here, not with the verifier's helper. */
function totpCode(secret: string): string {
	const counter = Math.floor(Date.now() / 1000 / 30);
	const message = Buffer.alloc(8);
	message.writeBigUInt64BE(BigInt(counter));
	const digest = createHmac("sha1", base32Decode(secret)).update(message).digest();
	const offset = (digest.at(-1) ?? 0) & 0x0f;
	const binary =
		((digest[offset] ?? 0) & 0x7f) * 0x1000000 +
		((digest[offset + 1] ?? 0) << 16) +
		((digest[offset + 2] ?? 0) << 8) +
		(digest[offset + 3] ?? 0);

	return String(binary % 1_000_000).padStart(6, "0");
}

test("a real signed-in account enables two-factor over HTTP and completes a login with a backup code", async () => {
	const app = createHttpApp();
	const account = await createLiveAccount();
	const enrollmentJar = jarFromCookieHeader(account.cookie);

	const enrollmentResponse = await call(app, "/v1/me/two-factor", {
		method: "POST",
		jar: enrollmentJar,
		body: { password: PASSWORD },
	});
	const enrollmentText = await enrollmentResponse.clone().text();
	if (enrollmentResponse.status !== 200) throw new Error(`enrollment failed ${enrollmentResponse.status}: ${enrollmentText}`);
	const enrollment = JSON.parse(enrollmentText) as { totpURI: string; backupCodes: string[] };
	const secret = new URL(enrollment.totpURI).searchParams.get("secret");
	if (!secret) throw new Error("Missing TOTP secret in enrollment");
	const backupCode = enrollment.backupCodes[0];
	if (!backupCode) throw new Error("Missing backup code in enrollment");

	const confirmResponse = await call(app, "/v1/me/two-factor/confirm", {
		method: "POST",
		jar: enrollmentJar,
		body: { code: totpCode(secret) },
	});
	expect(confirmResponse.status).toBe(200);

	const loginJar: CookieJar = new Map();
	const challengeResponse = await call(app, "/v1/auth/login", {
		method: "POST",
		jar: loginJar,
		body: { email: account.email, password: PASSWORD },
	});
	expect(challengeResponse.status).toBe(200);
	expect(await challengeResponse.json()).toMatchObject({ twoFactorRedirect: true });
	applyCookies(loginJar, challengeResponse);
	expect([...loginJar.keys()].some((name) => name.includes("two_factor"))).toBe(true);

	const wrong = await call(app, "/v1/auth/two-factor/verify", {
		method: "POST",
		jar: loginJar,
		body: { method: "totp", code: "000000" },
	});
	expect(wrong.status).toBe(401);
	expect(await wrong.json()).toMatchObject({ code: "auth.two_factor.invalid_code" });
	expect((await call(app, "/v1/me", { jar: loginJar })).status).toBe(401);

	const verified = await call(app, "/v1/auth/two-factor/verify", {
		method: "POST",
		jar: loginJar,
		body: { method: "backupCode", code: backupCode },
	});
	expect(verified.status).toBe(200);
	applyCookies(loginJar, verified);

	const me = await call(app, "/v1/me", { jar: loginJar });
	expect(me.status).toBe(200);
	expect(await me.json()).toMatchObject({ user: { email: account.email } });
}, 30_000);
