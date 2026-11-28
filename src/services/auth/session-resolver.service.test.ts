import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { invalidateSessionCache } from "@/integrations/better-auth/better-auth.session-cache";
import { type MethodStub, stubMethod } from "../../../tests/helpers/method-stub.helper";
import { sessionResolver } from "./session-resolver.service";

const SIGNED_IN_AT = new Date("2026-01-02T03:04:05.000Z");
const FAR_FUTURE = new Date("2100-01-01T00:00:00.000Z");
const PAST = new Date("2020-01-01T00:00:00.000Z");

let getSessionStub: MethodStub | undefined;

beforeEach(() => invalidateSessionCache());

afterEach(() => {
	getSessionStub?.restore();
	getSessionStub = undefined;
	invalidateSessionCache();
});

function cookieRequest(token: string): Request {
	return new Request("http://localhost/v1/me", { headers: { cookie: `better-auth.session_token=${token}` } });
}

function sessionPayload(token: string, banned: boolean, banExpires: Date | null) {
	return {
		user: {
			id: "user-1",
			name: "Ann",
			email: "ann@example.com",
			emailVerified: true,
			image: null,
			createdAt: SIGNED_IN_AT,
			updatedAt: SIGNED_IN_AT,
			role: "user",
			banned,
			banExpires,
			twoFactorEnabled: false,
		},
		session: {
			id: "session-1",
			userId: "user-1",
			token,
			createdAt: SIGNED_IN_AT,
			updatedAt: SIGNED_IN_AT,
			expiresAt: FAR_FUTURE,
		},
	};
}

function stubSession(token: string, banned: boolean, banExpires: Date | null): void {
	getSessionStub = stubMethod(betterAuthApi, "getSession", async () => sessionPayload(token, banned, banExpires));
}

describe("session cookie account status", () => {
	test("a permanently banned account's still-valid cookie yields no principal", async () => {
		stubSession("banned-token", true, null);

		const resolved = await sessionResolver.fromSessionCookie(cookieRequest("banned-token"), undefined, undefined);

		expect(resolved).toEqual({ user: null, session: null, profile: null });
	});

	test("a cookie of an account banned until a future date yields no principal", async () => {
		stubSession("timed-ban-token", true, FAR_FUTURE);

		const resolved = await sessionResolver.fromSessionCookie(cookieRequest("timed-ban-token"), undefined, undefined);

		expect(resolved).toEqual({ user: null, session: null, profile: null });
	});

	test("an expired timed ban no longer blocks the cookie", async () => {
		stubSession("expired-ban-token", true, PAST);

		const resolved = await sessionResolver.fromSessionCookie(cookieRequest("expired-ban-token"), undefined, undefined);

		expect(resolved.user).toMatchObject({ id: "user-1", banned: true });
		expect(resolved.session).toMatchObject({ id: "session-1", userId: "user-1" });
	});
});
