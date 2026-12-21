import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";

import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { invalidateSessionCache } from "@/integrations/better-auth/better-auth.session-cache";
import { apiKeysService } from "@/services/admin/access/api-keys.service";

import { stubNoProfileSessionLocks } from "../../../../tests/helpers/better-auth-session.helper";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { insertSessions, insertUsers, selectAdminAuditLogs, selectSessions } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { sessionResolver } from "./session-resolver.service";

// The resolver deletes sessions rejected by policy and records activity for idle-limited ones.
const db = useTestDatabase();

const NOW = new Date("2026-06-01T12:00:00.000Z");
const SIGNED_IN_AT = new Date("2026-06-01T11:59:00.000Z");
const FAR_FUTURE = new Date("2100-01-01T00:00:00.000Z");
const PAST = new Date("2020-01-01T00:00:00.000Z");

let getSessionStub: MethodStub | undefined;
let locksStub: MethodStub | undefined;
let authenticateStub: MethodStub | undefined;

beforeEach(() => {
	locksStub = stubNoProfileSessionLocks();
	setSystemTime(NOW);
	invalidateSessionCache();
});

afterEach(() => {
	getSessionStub?.restore();
	getSessionStub = undefined;
	authenticateStub?.restore();
	authenticateStub = undefined;
	locksStub?.restore();
	invalidateSessionCache();
	setSystemTime();
});

function cookieRequest(token: string, headers: Record<string, string> = {}): Request {
	return new Request("http://localhost/v1/me", { headers: { cookie: `better-auth.session_token=${token}`, ...headers } });
}

// The verdict column is the pre-change AUTH_CREDENTIALS_REGEX answer; the candidate
// column is the cheap pre-gate, which may be true without a match but never false with one.
const CREDENTIAL_CASES: Array<[label: string, header: string | null, verdict: boolean, candidate: boolean]> = [
	["no cookie header", null, false, false],
	["an empty header", "", false, false],
	["a profile-only cookie", "current_profile_id=profile-1", false, false],
	["an unlock-only cookie", "profile_unlock=unlock-1", false, false],
	["a plain session cookie", "better-auth.session_token=abc", true, true],
	["a __Secure- session cookie", "__Secure-better-auth.session_token=abc", true, true],
	["a __Host- session cookie", "__Host-better-auth.session_token=abc", true, true],
	["a session-data cookie", "better-auth.session_data=abc", true, true],
	["a legacy session_token cookie", "session_token=abc", true, true],
	["two session cookies", "better-auth.session_token=a; better-auth.session_token=b", true, true],
	["an unrelated cookie", "other_cookie=x", false, false],
	["a leading space before the first name", " better-auth.session_token=abc", false, true],
	["an auth name inside another value", "foo=better-auth.session_token=abc", false, true],
	["a spaced session name", "better-auth.session_token =abc", true, true],
	["a tab after the separator", "x=1;\tbetter-auth.session_token=abc", true, true],
];

test.each(CREDENTIAL_CASES)(
	"credential detection for %s keeps the regex verdict behind the pre-gate",
	(_label, header, verdict, candidate) => {
		expect(sessionResolver.hasCookieCredentials(header)).toBe(verdict);
		expect(sessionResolver.mightCarryCookieCredentials(header)).toBe(candidate);
	},
);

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

		const resolved = await sessionResolver.fromSessionCookie(cookieRequest("banned-token"), undefined, undefined, "banned-token");

		expect(resolved).toEqual({ user: null, session: null, profile: null });
	});

	test("a cookie of an account banned until a future date yields no principal", async () => {
		stubSession("timed-ban-token", true, FAR_FUTURE);

		const resolved = await sessionResolver.fromSessionCookie(cookieRequest("timed-ban-token"), undefined, undefined, "timed-ban-token");

		expect(resolved).toEqual({ user: null, session: null, profile: null });
	});

	test("an expired timed ban no longer blocks the cookie", async () => {
		stubSession("expired-ban-token", true, PAST);

		const resolved = await sessionResolver.fromSessionCookie(cookieRequest("expired-ban-token"), undefined, undefined, "expired-ban-token");

		expect(resolved.user).toMatchObject({ id: "user-1", banned: true });
		expect(resolved.session).toMatchObject({ id: "session-1", userId: "user-1" });
	});

	test("an unknown stored role is normalized to a regular user at the session boundary", async () => {
		const payload = sessionPayload("viewer-token", false, null);
		payload.user.role = "viewer";
		getSessionStub = stubMethod(betterAuthApi, "getSession", async () => payload);

		const resolved = await sessionResolver.fromSessionCookie(cookieRequest("viewer-token"), undefined, undefined, "viewer-token");

		expect(resolved.user?.role).toBe("user");
	});
});

function stubPolicySession(token: string, createdAt: Date, updatedAt: Date, policy: Record<string, unknown>): void {
	const payload = sessionPayload(token, false, null);
	getSessionStub = stubMethod(betterAuthApi, "getSession", async () => ({
		...payload,
		user: { ...payload.user, ...policy },
		session: { ...payload.session, createdAt, updatedAt },
	}));
}

test("an idle session stops resolving even while the 5s session cache holds it", async () => {
	stubPolicySession("idle-token", new Date("2026-06-01T09:00:00.000Z"), new Date("2026-06-01T11:00:00.000Z"), {
		sessionIdleSeconds: 600,
		sessionLifetimeSeconds: 86_400,
	});

	const first = await sessionResolver.fromSessionCookie(cookieRequest("idle-token"), undefined, undefined, "idle-token");
	const second = await sessionResolver.fromSessionCookie(cookieRequest("idle-token"), undefined, undefined, "idle-token");

	expect(first).toEqual({ user: null, session: null, profile: null });
	expect(second).toEqual({ user: null, session: null, profile: null });
});

test("a session beyond its per-user lifetime stops resolving", async () => {
	stubPolicySession("old-token", new Date("2026-05-31T11:59:00.000Z"), SIGNED_IN_AT, { sessionLifetimeSeconds: 600 });

	expect(await sessionResolver.fromSessionCookie(cookieRequest("old-token"), undefined, undefined, "old-token")).toEqual({
		user: null,
		session: null,
		profile: null,
	});
});

test("the missing-session debug log omits the request query string", async () => {
	getSessionStub = stubMethod(betterAuthApi, "getSession", async () => null);
	const debug = stubMethod(sessionResolver.logger, "debug", () => undefined);
	try {
		await sessionResolver.fromSessionCookie(
			new Request("http://localhost/v1/me?token=query-secret", { headers: { cookie: "better-auth.session_token=missing" } }),
			undefined,
			undefined,
			"missing",
		);

		expect(debug.calls).toEqual([["Missing session", { method: "GET", path: "/v1/me" }]]);
		expect(JSON.stringify(debug.calls)).not.toContain("query-secret");
	} finally {
		debug.restore();
	}
});

describe("API-key account status", () => {
	function apiKeyRequest(): Request {
		return new Request("http://localhost/v1/me", { headers: { "x-api-key": "rv_owned-key" } });
	}

	function stubAuthenticate(user: Record<string, unknown>): void {
		authenticateStub = stubMethod(apiKeysService, "authenticate", async () => ({ id: "key-1", scope: "full", expiresAt: null, user }));
	}

	/** The owner record a cached principal carries, with per-case ban overrides. */
	function keyOwner(overrides: Record<string, unknown> = {}): Record<string, unknown> {
		return {
			id: "key-owner-1",
			createdAt: SIGNED_IN_AT.toISOString(),
			updatedAt: SIGNED_IN_AT.toISOString(),
			name: "Key Owner",
			email: "key-owner@example.com",
			emailVerified: true,
			image: null,
			role: "admin",
			banned: false,
			banReason: null,
			banExpires: null,
			twoFactorEnabled: true,
			sessionLifetimeSeconds: 3_600,
			sessionIdleSeconds: 600,
			...overrides,
		};
	}

	test("an integration key resolves to the owner record its principal carries", async () => {
		stubAuthenticate(keyOwner());

		const resolved = await sessionResolver.fromApiKey(apiKeyRequest(), "rv_owned-key", undefined);

		expect(resolved.user).toEqual({
			banned: false,
			banExpires: null,
			banReason: null,
			createdAt: SIGNED_IN_AT.toISOString(),
			email: "key-owner@example.com",
			emailVerified: true,
			id: "key-owner-1",
			image: null,
			name: "Key Owner",
			role: "admin",
			sessionIdleSeconds: 600,
			sessionLifetimeSeconds: 3_600,
			twoFactorEnabled: true,
			updatedAt: SIGNED_IN_AT.toISOString(),
		});
		expect(resolved.session).toBeNull();
		expect(resolved.profile).toBeNull();
		expect(resolved.apiKey).toEqual({ id: "key-1", scope: "full" });
	});

	test("a blocked owner's key yields no principal", async () => {
		stubAuthenticate(keyOwner({ banned: true, banReason: "abuse" }));

		const resolved = await sessionResolver.fromApiKey(apiKeyRequest(), "rv_owned-key", undefined);

		expect(resolved).toEqual({ user: null, session: null, profile: null });
	});

	test("an expired timed ban does not block the owner's key", async () => {
		stubAuthenticate(keyOwner({ banned: true, banReason: "abuse", banExpires: PAST }));

		const resolved = await sessionResolver.fromApiKey(apiKeyRequest(), "rv_owned-key", undefined);

		expect(resolved.user).toMatchObject({ id: "key-owner-1", banned: true, role: "admin" });
	});
});

test("a missing session stays missing from the 5s cache until the cache is invalidated", async () => {
	let current: ReturnType<typeof sessionPayload> | null = null;
	getSessionStub = stubMethod(betterAuthApi, "getSession", async () => current);

	const first = await sessionResolver.fromSessionCookie(cookieRequest("missing-token"), undefined, undefined, "missing-token");
	current = sessionPayload("missing-token", false, null);
	const second = await sessionResolver.fromSessionCookie(cookieRequest("missing-token"), undefined, undefined, "missing-token");
	invalidateSessionCache();
	const third = await sessionResolver.fromSessionCookie(cookieRequest("missing-token"), undefined, undefined, "missing-token");

	expect(first).toEqual({ user: null, session: null, profile: null });
	expect(second).toEqual({ user: null, session: null, profile: null });
	expect(third.user?.id).toBe("user-1");
	expect(getSessionStub.calls).toHaveLength(2);
});

test("non-numeric session policy fields read as no per-user policy", async () => {
	stubPolicySession("string-policy-token", new Date("2026-05-31T11:59:00.000Z"), SIGNED_IN_AT, {
		sessionLifetimeSeconds: "600",
		sessionIdleSeconds: "600",
	});

	const resolved = await sessionResolver.fromSessionCookie(
		cookieRequest("string-policy-token"),
		undefined,
		undefined,
		"string-policy-token",
	);

	expect(resolved.session).toMatchObject({ id: "session-1", userId: "user-1" });
	expect(resolved.user?.sessionLifetimeSeconds).toBeNull();
	expect(resolved.user?.sessionIdleSeconds).toBeNull();
});

test("an active session within its policy still resolves", async () => {
	await insertUsers(db.client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	stubPolicySession("active-token", new Date("2026-06-01T11:58:00.000Z"), new Date("2026-06-01T11:59:30.000Z"), {
		sessionIdleSeconds: 600,
		sessionLifetimeSeconds: 3_600,
	});

	const resolved = await sessionResolver.fromSessionCookie(cookieRequest("active-token"), undefined, undefined, "active-token");

	expect(resolved.session).toMatchObject({ id: "session-1", userId: "user-1" });
});

test("session checks read the row without refresh and record activity after accepting it", async () => {
	await insertUsers(db.client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertSessions(db.client(), {
		id: "session-1",
		userId: "user-1",
		token: "active-token",
		createdAt: new Date("2026-06-01T11:00:00.000Z"),
		updatedAt: new Date("2026-06-01T11:59:00.000Z"),
		expiresAt: FAR_FUTURE,
	});
	let captured: { query?: { disableRefresh?: boolean } } | undefined;
	getSessionStub = stubMethod(betterAuthApi, "getSession", (input: { query?: { disableRefresh?: boolean } }) => {
		captured = input;
		const payload = sessionPayload("active-token", false, null);

		return {
			...payload,
			user: { ...payload.user, sessionIdleSeconds: 600, sessionLifetimeSeconds: 3_600 },
		};
	});

	const resolved = await sessionResolver.fromSessionCookie(cookieRequest("active-token"), undefined, undefined, "active-token");

	expect(captured?.query?.disableRefresh).toBe(true);
	expect(resolved.session?.updatedAt).toBe(NOW.toISOString());
	expect((await selectSessions(db.client()))[0]?.updatedAt.toISOString()).toBe(NOW.toISOString());
});

test("a session rejected by its idle policy is deleted, audited and stays invalid", async () => {
	await insertUsers(db.client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertSessions(db.client(), {
		id: "session-1",
		userId: "user-1",
		token: "idle-token",
		createdAt: new Date("2026-06-01T09:00:00.000Z"),
		updatedAt: new Date("2026-06-01T11:00:00.000Z"),
		expiresAt: FAR_FUTURE,
	});
	stubPolicySession("idle-token", new Date("2026-06-01T09:00:00.000Z"), new Date("2026-06-01T11:00:00.000Z"), {
		sessionIdleSeconds: 600,
		sessionLifetimeSeconds: 86_400,
	});
	const request = cookieRequest("idle-token", {
		"x-reelvault-client-ip": "203.0.113.70",
		"x-request-id": "req-session-rejected",
		"user-agent": "audit-test",
	});

	const resolved = await sessionResolver.fromSessionCookie(request, undefined, undefined, "idle-token");

	expect(resolved).toEqual({ user: null, session: null, profile: null });
	expect(await selectSessions(db.client())).toEqual([]);
	await waitFor(async () => (await selectAdminAuditLogs(db.client())).length === 1);
	const rows = await selectAdminAuditLogs(db.client());
	expect(rows).toMatchObject([
		{
			resourceType: "auth.session_revocation",
			resourceId: "session-1",
			actorUserId: "user-1",
			requestId: "req-session-rejected",
			ipAddress: "203.0.113.70",
			userAgent: "audit-test",
		},
	]);
	expect(JSON.parse(rows[0]?.afterJson ?? "{}")).toEqual({
		outcome: "revoked",
		reason: "session_policy",
		userId: "user-1",
	});
	expect(JSON.stringify(rows)).not.toContain("idle-token");
});

test("a blocked account's session is deleted and its revocation audited with the block reason", async () => {
	await insertUsers(db.client(), {
		id: "user-1",
		name: "Ann",
		email: "ann@example.com",
		emailVerified: true,
		banned: true,
	});
	await insertSessions(db.client(), {
		id: "session-1",
		userId: "user-1",
		token: "banned-token",
		createdAt: SIGNED_IN_AT,
		updatedAt: SIGNED_IN_AT,
		expiresAt: FAR_FUTURE,
	});
	stubSession("banned-token", true, null);

	const resolved = await sessionResolver.fromSessionCookie(cookieRequest("banned-token"), undefined, undefined, "banned-token");

	expect(resolved).toEqual({ user: null, session: null, profile: null });
	expect(await selectSessions(db.client())).toEqual([]);
	await waitFor(async () => (await selectAdminAuditLogs(db.client())).length === 1);
	const rows = await selectAdminAuditLogs(db.client());
	expect(JSON.parse(rows[0]?.afterJson ?? "{}")).toEqual({
		outcome: "revoked",
		reason: "account_blocked",
		userId: "user-1",
	});
});
