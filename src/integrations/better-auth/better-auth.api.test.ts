import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { makeSignature } from "better-auth/crypto";
import { eq } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";

import { type MethodStub, stubMethod } from "../../../tests/helpers/method-stub.helper";
import { betterAuthApi } from "./better-auth.api";
import { auth } from "./better-auth.config";
import { getOrSetSession, invalidateSessionCache } from "./better-auth.session-cache";

const FAR_FUTURE = new Date("2100-01-01T00:00:00.000Z");
const PAST = new Date("2020-01-01T00:00:00.000Z");
const SESSION_COOKIE = "__Secure-better-auth.session_token";
const CHALLENGE_IDENTIFIERS = ["api-test-challenge-valid", "api-test-challenge-expired"];

const stubs: MethodStub[] = [];
let ctx: Awaited<typeof auth.$context>;

beforeAll(async () => {
	databaseFactory.migrate();
	ctx = await auth.$context;
});

beforeEach(() => {
	invalidateSessionCache();
});

afterEach(async () => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	invalidateSessionCache();
	const client = databaseFactory.getClient();
	for (const identifier of CHALLENGE_IDENTIFIERS) {
		await client.delete(schema.verifications).where(eq(schema.verifications.identifier, identifier));
	}
});

function sessionPayload(expiresAt: Date): { user: { id: string }; session: { id: string; expiresAt: Date } } {
	return { user: { id: "user-1" }, session: { id: "session-1", expiresAt } };
}

function headersWithCookie(value: string): Headers {
	return new Headers({ cookie: `${SESSION_COOKIE}=${value}` });
}

describe("the cached signed-in account lookup", () => {
	test("the same session cookie resolves its account from the cache on the second lookup", async () => {
		const reader = stubMethod(betterAuthApi, "getSession", () => sessionPayload(FAR_FUTURE));
		stubs.push(reader);
		const headers = headersWithCookie("token-1.sig");

		expect(await betterAuthApi.getSessionUserId(headers)).toBe("user-1");
		expect(await betterAuthApi.getSessionUserId(headers)).toBe("user-1");
		expect(reader.calls.length).toBe(1);
	});

	test("a session the auth derive already read is not read again", async () => {
		const reader = stubMethod(betterAuthApi, "getSession", () => sessionPayload(FAR_FUTURE));
		stubs.push(reader);
		const headers = headersWithCookie("token-1.sig");

		await getOrSetSession("token-1.sig", () => betterAuthApi.getSession({ headers, query: { disableCookieCache: true } }));

		expect(await betterAuthApi.getSessionUserId(headers)).toBe("user-1");
		expect(reader.calls.length).toBe(1);
	});

	test("a session cookie better-auth does not read under its own name is never cached", async () => {
		const reader = stubMethod(betterAuthApi, "getSession", () => sessionPayload(FAR_FUTURE));
		stubs.push(reader);
		const headers = new Headers({ cookie: "better-auth.session_token=token-1.sig" });

		expect(await betterAuthApi.getSessionUserId(headers)).toBe("user-1");
		expect(await betterAuthApi.getSessionUserId(headers)).toBe("user-1");
		expect(reader.calls.length).toBe(2);
	});

	test("a repeated session cookie keeps its first value as the cache key", async () => {
		const reader = stubMethod(betterAuthApi, "getSession", () => sessionPayload(FAR_FUTURE));
		stubs.push(reader);
		await getOrSetSession("token-1.sig", () =>
			betterAuthApi.getSession({ headers: headersWithCookie("token-1.sig"), query: { disableCookieCache: true } }),
		);
		const headers = new Headers({ cookie: `${SESSION_COOKIE}=token-1.sig; ${SESSION_COOKIE}=token-2.sig` });

		expect(await betterAuthApi.getSessionUserId(headers)).toBe("user-1");
		expect(reader.calls.length).toBe(1);
	});

	test("spaces around a session cookie's name and value do not change its cache key", async () => {
		const reader = stubMethod(betterAuthApi, "getSession", () => sessionPayload(FAR_FUTURE));
		stubs.push(reader);
		await getOrSetSession("token-1.sig", () =>
			betterAuthApi.getSession({ headers: headersWithCookie("token-1.sig"), query: { disableCookieCache: true } }),
		);
		const headers = new Headers({ cookie: `theme=dark;  ${SESSION_COOKIE} = token-1.sig ` });

		expect(await betterAuthApi.getSessionUserId(headers)).toBe("user-1");
		expect(reader.calls.length).toBe(1);
	});

	test("a quoted session cookie is unquoted before it keys the cache", async () => {
		const reader = stubMethod(betterAuthApi, "getSession", () => sessionPayload(FAR_FUTURE));
		stubs.push(reader);
		await getOrSetSession("token-1.sig", () =>
			betterAuthApi.getSession({ headers: headersWithCookie("token-1.sig"), query: { disableCookieCache: true } }),
		);
		const headers = new Headers({ cookie: `${SESSION_COOKIE}="token-1.sig"` });

		expect(await betterAuthApi.getSessionUserId(headers)).toBe("user-1");
		expect(reader.calls.length).toBe(1);
	});

	test("a percent-escaped session cookie is decoded before it keys the cache", async () => {
		const reader = stubMethod(betterAuthApi, "getSession", () => sessionPayload(FAR_FUTURE));
		stubs.push(reader);
		await getOrSetSession("token-1.sig", () =>
			betterAuthApi.getSession({ headers: headersWithCookie("token-1.sig"), query: { disableCookieCache: true } }),
		);
		const headers = new Headers({ cookie: `${SESSION_COOKIE}=token%2D1.sig` });

		expect(await betterAuthApi.getSessionUserId(headers)).toBe("user-1");
		expect(reader.calls.length).toBe(1);
	});

	test("the identity behind a cookie carries both the account and its auth session id", async () => {
		stubMethod(betterAuthApi, "getSession", () => sessionPayload(FAR_FUTURE));
		const headers = headersWithCookie("token-identity.sig");

		expect(await betterAuthApi.getSessionIdentity(headers)).toEqual({ userId: "user-1", sessionId: "session-1" });
	});

	test("a session whose expiry has passed resolves to no account", async () => {
		const reader = stubMethod(betterAuthApi, "getSession", () => sessionPayload(PAST));
		stubs.push(reader);
		const headers = headersWithCookie("token-1.sig");

		expect(await betterAuthApi.getSessionUserId(headers)).toBeNull();
		expect(await betterAuthApi.getSessionUserId(headers)).toBeNull();
		expect(await betterAuthApi.getSessionIdentity(headers)).toBeNull();
		expect(reader.calls.length).toBe(1);
	});
});

describe("current password verification", () => {
	test("accepts the stored password and refuses a different one", async () => {
		const email = `verify-password-${crypto.randomUUID()}@example.com`;
		const signUp = await betterAuthApi.signUpEmail({ name: "Verify", email, password: "correct-horse-battery" });
		expect(signUp.status).toBe(200);
		const headers = new Headers({
			cookie: signUp.headers
				.getSetCookie()
				.map((cookie) => cookie.split(";")[0])
				.join("; "),
		});
		try {
			expect(await betterAuthApi.verifyCurrentPassword({ password: "correct-horse-battery", headers })).toBe(true);
			expect(await betterAuthApi.verifyCurrentPassword({ password: "wrong-password", headers })).toBe(false);
		} finally {
			await databaseFactory.getClient().delete(schema.users).where(eq(schema.users.email, email));
		}
	});
});

describe("the pending two-factor account", () => {
	test("a pending two-factor challenge belongs to the signed-in account when a session is present", async () => {
		const reader = stubMethod(betterAuthApi, "getSession", () => sessionPayload(FAR_FUTURE));
		stubs.push(reader);
		const challengeName = ctx.createAuthCookie("two_factor").name;
		const headers = new Headers({ cookie: `${SESSION_COOKIE}=token-1.sig; ${challengeName}=someone-else.sig` });

		expect(await betterAuthApi.resolvePendingTwoFactorUserId(headers)).toBe("user-1");
		expect(reader.calls.length).toBe(1);
	});

	test("a pending two-factor challenge belongs to the account its signed cookie names", async () => {
		const reader = stubMethod(betterAuthApi, "getSession", () => null);
		stubs.push(reader);
		const client = databaseFactory.getClient();
		await client.insert(schema.verifications).values({
			id: "api-test-verification-valid",
			identifier: "api-test-challenge-valid",
			value: "challenge-user-1",
			expiresAt: FAR_FUTURE,
		});
		const challengeName = ctx.createAuthCookie("two_factor").name;
		const headers = new Headers({
			cookie: `${challengeName}=api-test-challenge-valid.${await makeSignature("api-test-challenge-valid", ctx.secret)}`,
		});

		expect(await betterAuthApi.resolvePendingTwoFactorUserId(headers)).toBe("challenge-user-1");
	});

	test("an expired two-factor challenge belongs to no account", async () => {
		const reader = stubMethod(betterAuthApi, "getSession", () => null);
		stubs.push(reader);
		const client = databaseFactory.getClient();
		await client.insert(schema.verifications).values({
			id: "api-test-verification-expired",
			identifier: "api-test-challenge-expired",
			value: "challenge-user-1",
			expiresAt: PAST,
		});
		const challengeName = ctx.createAuthCookie("two_factor").name;
		const headers = new Headers({
			cookie: `${challengeName}=api-test-challenge-expired.${await makeSignature("api-test-challenge-expired", ctx.secret)}`,
		});

		expect(await betterAuthApi.resolvePendingTwoFactorUserId(headers)).toBeNull();
	});
});
