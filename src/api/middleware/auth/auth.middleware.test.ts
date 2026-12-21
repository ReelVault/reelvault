import { afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia, t } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { cookieSchemeMiddleware } from "@/api/middleware/http/cookie-scheme.middleware";
import { env } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";
import { profilePoliciesRepository } from "@/repositories/users/profiles/profile-policies.repository";
import { type ProfileRow, profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { usersRepository } from "@/repositories/users/users.repository";
import { apiKeysService } from "@/services/admin/access/api-keys.service";

import { stubNoProfileSessionLocks } from "../../../../tests/helpers/better-auth-session.helper";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";

function createMockProfile(overrides: Partial<ProfileRow> = {}): ProfileRow {
	return {
		id: "profile-1",
		userId: "user-1",
		name: "Default",
		avatarUrl: null,
		pin: null,
		policyId: null,
		createdAt: new Date("2026-08-01T00:00:00.000Z"),
		updatedAt: new Date("2026-08-01T00:00:00.000Z"),
		...overrides,
	};
}

const [{ adminFragments, authMiddleware, peekResolvedSession }, { auth }, { invalidateSessionCache }] = await Promise.all([
	import("./auth.middleware"),
	import("@/integrations/better-auth/better-auth.config"),
	import("@/integrations/better-auth/better-auth.session-cache"),
]);

const originalGetSession = auth.api.getSession;
const stubs: MethodStub[] = [];

beforeEach(() => {
	stubs.push(stubNoProfileSessionLocks());
});

afterEach(() => {
	auth.api.getSession = originalGetSession;
	for (const stub of stubs.splice(0)) stub.restore();
	invalidateSessionCache();
});

const SESSION_USER = {
	id: "user-1",
	name: "User",
	email: "user@example.com",
	emailVerified: true,
	createdAt: new Date("2026-01-01T00:00:00.000Z"),
	updatedAt: new Date("2026-01-01T00:00:00.000Z"),
	role: "user",
	banned: false,
};

function mockSession(user = SESSION_USER): void {
	auth.api.getSession = (async () => ({ user, session: { id: "session-1" } })) as typeof auth.api.getSession;
}

function probeApp() {
	return new Elysia()
		.use(domainErrorsMiddleware)
		.use(authMiddleware)
		.get("/probe", ({ user, session, profile }) => ({
			userId: user?.id ?? null,
			role: user?.role ?? null,
			hasSession: session !== null,
			profileId: profile?.id ?? null,
		}))
		.get("/guarded", () => ({ ok: true }), { auth: true })
		.get("/admin", () => ({ ok: true }), { adminOnly: true })
		.get("/profiled", () => ({ ok: true }), { profileRequired: true })
		.get("/v1/images/*", () => ({ ok: true }))
		.post("/v1/images/*", () => ({ ok: true }))
		.get("/v1/plugins/ui/:pluginId/*", () => ({ ok: true }))
		.get("/v1/plugins/ui/manifest", () => ({ ok: true }), { auth: true })
		.get("/v1/health", ({ user }) => ({ role: user?.role ?? null }))
		.get("/v1/health/live", () => ({ ok: true }))
		.get("/v1/health/ready", () => ({ ok: true }))
		.get("/v1/server", () => ({ ok: true }))
		.get("/v1/server/capabilities", () => ({ ok: true }))
		.get("/v1/announcement", () => ({ ok: true }))
		.get("/metrics", () => ({ ok: true }));
}

test("requests without auth credentials skip session verification entirely", async () => {
	let getSessionCalled = false;
	auth.api.getSession = (() => {
		getSessionCalled = true;

		return Promise.resolve(null);
	}) as typeof auth.api.getSession;

	const response = await probeApp().handle(new Request("http://localhost/probe", { headers: { cookie: "other_cookie=x" } }));

	expect(await response.json()).toEqual({ userId: null, role: null, hasSession: false, profileId: null });
	expect(getSessionCalled).toBe(false);
});

test("authorization header and session cookies both count as credentials", async () => {
	mockSession();

	const bearer = await probeApp().handle(new Request("http://localhost/probe", { headers: { authorization: "Bearer x" } }));
	expect((await bearer.json()).userId).toBe("user-1");

	for (const cookie of [
		"session_token=abc",
		"__Secure-better-auth.session_token=abc",
		"__Host-better-auth.session_token=abc",
		"better-auth.session_token=abc",
	]) {
		const response = await probeApp().handle(new Request("http://localhost/probe", { headers: { cookie } }));
		expect((await response.json()).userId).toBe("user-1");
	}
});

// Credential verdicts before the single-scan change: only headers the resolver could act
// on may start a session lookup. The extraction-based fold must not turn a listed
// better-auth cookie (session_data) or the legacy session_token name into an anonymous
// verdict, and the pre-gate must not turn a non-credential cookie into a lookup.
const CREDENTIAL_MATRIX: Array<[label: string, headers: Record<string, string>, sessionCalls: number]> = [
	["no headers", {}, 0],
	["an empty cookie header", { cookie: "" }, 0],
	["a profile-only cookie", { cookie: "current_profile_id=profile-1" }, 0],
	["an unlock-only cookie", { cookie: "profile_unlock=unlock-1" }, 0],
	["a session cookie", { cookie: "better-auth.session_token=abc" }, 1],
	["a __Secure- session cookie", { cookie: "__Secure-better-auth.session_token=abc" }, 1],
	["a __Host- session cookie", { cookie: "__Host-better-auth.session_token=abc" }, 1],
	["a session-data-only cookie", { cookie: "better-auth.session_data=abc" }, 1],
	["two session cookies", { cookie: "better-auth.session_token=a; better-auth.session_token=b" }, 1],
	["the legacy session_token name", { cookie: "session_token=abc" }, 1],
	["an authorization header", { authorization: "Bearer x" }, 1],
	["a non-rv_ x-api-key", { "x-api-key": "plain-key" }, 1],
	["an unrelated cookie", { cookie: "other_cookie=x" }, 0],
	["a tab after the separator", { cookie: "x=1;\tbetter-auth.session_token=abc" }, 1],
	["an auth name inside another value", { cookie: "foo=better-auth.session_token=abc" }, 0],
	["a spaced session name", { cookie: "better-auth.session_token =abc" }, 1],
];

test.each(CREDENTIAL_MATRIX)("credential detection for %s starts %i session lookups", async (_label, headers, sessionCalls) => {
	let calls = 0;
	auth.api.getSession = (() => {
		calls++;
		return Promise.resolve(null);
	}) as typeof auth.api.getSession;

	const response = await probeApp().handle(new Request("http://localhost/probe", { headers }));

	expect(await response.json()).toEqual({ userId: null, role: null, hasSession: false, profileId: null });
	expect(calls).toBe(sessionCalls);
});

test.each([
	["plain HTTP mismatch, session cookie", false, "better-auth.session_token=abc", 1],
	["HTTPS match, __Secure- session cookie", true, "__Secure-better-auth.session_token=abc", 1],
	["plain HTTP mismatch, session-data cookie", false, "better-auth.session_data=abc", 1],
	["plain HTTP mismatch, profile-only cookie", false, "current_profile_id=profile-1", 0],
	["HTTPS match, profile-only cookie", true, "current_profile_id=profile-1", 0],
])("scheme adaptation keeps the credential verdict for %s", async (_label, https, cookie, sessionCalls) => {
	const originalAppSecure = env.APP_SECURE;
	const originalSecureCookies = serverConfig.auth.secureCookies;
	env.APP_SECURE = https ? undefined : "false";
	serverConfig.auth.secureCookies = true;
	let calls = 0;
	auth.api.getSession = (() => {
		calls++;
		return Promise.resolve(null);
	}) as typeof auth.api.getSession;
	try {
		const app = new Elysia()
			.use(cookieSchemeMiddleware)
			.use(domainErrorsMiddleware)
			.use(authMiddleware)
			.get("/probe", ({ user }) => ({ userId: user?.id ?? null }));

		const response = await app.handle(new Request(`${https ? "https" : "http"}://localhost/probe`, { headers: { cookie } }));

		expect(await response.json()).toEqual({ userId: null });
		expect(calls).toBe(sessionCalls);
	} finally {
		env.APP_SECURE = originalAppSecure;
		serverConfig.auth.secureCookies = originalSecureCookies;
	}
});

test("the extracted session token keys the 5s session cache", async () => {
	let calls = 0;
	auth.api.getSession = (() => {
		calls++;
		return Promise.resolve({ user: SESSION_USER, session: { id: "session-1" } });
	}) as typeof auth.api.getSession;
	const app = probeApp();

	await app.handle(new Request("http://localhost/probe", { headers: { cookie: "better-auth.session_token=cache-token" } }));
	await app.handle(new Request("http://localhost/probe", { headers: { cookie: "better-auth.session_token=cache-token" } }));

	expect(calls).toBe(1);
});

test("a state-changing request carrying a session cookie is refused from an untrusted origin", async () => {
	mockSession();
	const app = probeApp().post("/probe", ({ user }) => ({ userId: user?.id ?? null }));

	const response = await app.handle(
		new Request("http://localhost/probe", {
			method: "POST",
			headers: { cookie: "better-auth.session_token=abc", origin: "http://evil.example" },
		}),
	);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ statusCode: 403, code: "auth.origin_denied" });
});

test("a state-changing request carrying a session cookie is accepted from a trusted origin or an origin-less request with a non-simple header", async () => {
	mockSession();
	const app = probeApp().post("/probe", ({ user }) => ({ userId: user?.id ?? null }));

	const cases: Array<Record<string, string>> = [
		{ origin: "http://localhost:5173" },
		{ "x-requested-with": "XMLHttpRequest" },
		{ "content-type": "application/json" },
	];
	for (const extra of cases) {
		const response = await app.handle(
			new Request("http://localhost/probe", {
				method: "POST",
				headers: { cookie: "better-auth.session_token=abc", ...extra },
			}),
		);

		expect(await response.json()).toEqual({ userId: "user-1" });
	}
});

test("a cross-origin cookie mutation is refused before its body is parsed", async () => {
	mockSession();
	const app = probeApp().post("/with-body", () => ({ ok: true }), { body: t.Object({ name: t.String() }) });

	const response = await app.handle(
		new Request("http://localhost/with-body", {
			method: "POST",
			headers: { cookie: "better-auth.session_token=abc", origin: "http://evil.example", "content-type": "application/json" },
			// Malformed on purpose: the parser would reject it before the derive, so only a check
			// that runs in onRequest can answer the origin error first.
			body: "{not json",
		}),
	);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "auth.origin_denied" });
});

test("a cookie-bearing form post without an Origin is refused as login CSRF", async () => {
	mockSession();
	const app = probeApp().post("/probe", ({ user }) => ({ userId: user?.id ?? null }));

	const response = await app.handle(
		new Request("http://localhost/probe", {
			method: "POST",
			headers: { cookie: "better-auth.session_token=abc", "content-type": "application/x-www-form-urlencoded" },
		}),
	);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ statusCode: 403, code: "auth.origin_denied" });
});

test("public GET image requests skip session verification even with credentials", async () => {
	let getSessionCalled = false;
	auth.api.getSession = (() => {
		getSessionCalled = true;

		return Promise.resolve({ user: SESSION_USER, session: { id: "session-1" } });
	}) as typeof auth.api.getSession;

	const response = await probeApp().handle(
		new Request("http://localhost/v1/images/cache/poster.webp", { headers: { cookie: "session_token=abc" } }),
	);

	expect(response.status).toBe(200);
	expect(getSessionCalled).toBe(false);

	// Non-GET requests to the same prefix still go through verification.
	const post = await probeApp().handle(
		new Request("http://localhost/v1/images/cache/poster.webp", {
			method: "POST",
			headers: { cookie: "session_token=abc", "x-requested-with": "XMLHttpRequest" },
		}),
	);
	expect(post.status).toBe(200);
	expect(getSessionCalled).toBe(true);
});

test("plugin UI assets are public while the UI manifest stays guarded", async () => {
	let getSessionCalled = false;
	auth.api.getSession = (() => {
		getSessionCalled = true;

		return Promise.resolve(null);
	}) as typeof auth.api.getSession;

	// Cross-origin ESM import carries no credentials — the asset must load anyway.
	const asset = await probeApp().handle(new Request("http://localhost/v1/plugins/ui/org.example.x/dist/ui/index.js"));
	expect(asset.status).toBe(200);
	expect(getSessionCalled).toBe(false);

	// The manifest is role-filtered, so it must reject anonymous requests.
	const manifest = await probeApp().handle(new Request("http://localhost/v1/plugins/ui/manifest"));
	expect(manifest.status).toBe(401);
});

test("public health, setup and capability GETs skip session verification", async () => {
	let getSessionCalled = false;
	auth.api.getSession = (() => {
		getSessionCalled = true;

		return Promise.resolve(null);
	}) as typeof auth.api.getSession;

	for (const path of ["/v1/health", "/v1/health/", "/v1/server", "/v1/server/capabilities", "/v1/announcement"]) {
		const response = await probeApp().handle(new Request(`http://localhost${path}`, { headers: { cookie: "session_token=abc" } }));
		expect(response.status).toBe(200);
	}

	expect(getSessionCalled).toBe(false);
});

test("a fresh health request authenticates the admin while the cached summary stays anonymous", async () => {
	mockSession({ ...SESSION_USER, role: "admin" });

	const fresh = await probeApp().handle(new Request("http://localhost/v1/health?fresh=true", { headers: { cookie: "session_token=abc" } }));
	expect(await fresh.json()).toEqual({ role: "admin" });

	const cached = await probeApp().handle(new Request("http://localhost/v1/health", { headers: { cookie: "session_token=abc" } }));
	expect(await cached.json()).toEqual({ role: null });
});

test("metrics still verifies credentials", async () => {
	let getSessionCalled = false;
	auth.api.getSession = (() => {
		getSessionCalled = true;

		return Promise.resolve(null);
	}) as typeof auth.api.getSession;

	const response = await probeApp().handle(new Request("http://localhost/metrics", { headers: { cookie: "session_token=abc" } }));

	expect(response.status).toBe(200);
	expect(getSessionCalled).toBe(true);
});

test("an expired session yields an anonymous context", async () => {
	auth.api.getSession = (async () => null) as typeof auth.api.getSession;

	const response = await probeApp().handle(new Request("http://localhost/probe", { headers: { cookie: "session_token=abc" } }));
	expect((await response.json()).userId).toBe(null);
});

test("profile is only exposed when it belongs to the authenticated user", async () => {
	mockSession();
	stubs.push(spyOnFindCached(createMockProfile({ id: "profile-2", userId: "user-2" })));
	const foreign = await probeApp().handle(
		new Request("http://localhost/probe", { headers: { cookie: "session_token=abc", "x-profile-id": "profile-2" } }),
	);
	expect((await foreign.json()).profileId).toBe(null);
	stubs.pop()?.restore();

	stubs.push(spyOnFindCached(createMockProfile({ id: "profile-1", userId: "user-1" })));
	const own = await probeApp().handle(
		new Request("http://localhost/probe", { headers: { cookie: "session_token=abc", "x-profile-id": "profile-1" } }),
	);
	expect((await own.json()).profileId).toBe("profile-1");
});

/** A request whose `cookie` header reads are counted, proving the public path never touches the header. */
class CookieCountingRequest extends Request {
	cookieReads = 0;

	constructor(input: string, init?: RequestInit) {
		super(input, init);
		const proxy = new Proxy(super.headers, {
			get: (target, property) => {
				if (property === "get") {
					return (name: string) => {
						if (name.toLowerCase() === "cookie") this.cookieReads++;
						return target.get(name);
					};
				}
				const value: unknown = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		Object.defineProperty(this, "headers", { value: proxy });
	}
}

test("a cookie-selected profile resolves when scheme adaptation rewrites the session cookie", async () => {
	mockSession();
	stubs.push(spyOnFindCached(createMockProfile({ id: "profile-1", userId: "user-1" })));
	const originalAppSecure = env.APP_SECURE;
	const originalSecureCookies = serverConfig.auth.secureCookies;
	env.APP_SECURE = "false";
	serverConfig.auth.secureCookies = true;
	try {
		const app = new Elysia()
			.use(cookieSchemeMiddleware)
			.use(domainErrorsMiddleware)
			.use(authMiddleware)
			.get("/probe", ({ user, profile }) => ({ userId: user?.id ?? null, profileId: profile?.id ?? null }));

		const response = await app.handle(
			new Request("http://localhost/probe", { headers: { cookie: "better-auth.session_token=abc; current_profile_id=profile-1" } }),
		);

		expect(await response.json()).toEqual({ userId: "user-1", profileId: "profile-1" });
	} finally {
		env.APP_SECURE = originalAppSecure;
		serverConfig.auth.secureCookies = originalSecureCookies;
	}
});

test("a public GET image request with scheme adaptation skips session verification", async () => {
	let getSessionCalled = false;
	auth.api.getSession = (() => {
		getSessionCalled = true;

		return Promise.resolve({ user: SESSION_USER, session: { id: "session-1" } });
	}) as typeof auth.api.getSession;
	const app = new Elysia()
		.use(cookieSchemeMiddleware)
		.use(domainErrorsMiddleware)
		.use(authMiddleware)
		.get("/v1/images/*", () => ({ ok: true }));

	const response = await app.handle(
		new Request("http://localhost/v1/images/cache/poster.webp", {
			headers: { cookie: "better-auth.session_token=abc; current_profile_id=profile-1" },
		}),
	);

	expect(response.status).toBe(200);
	expect(getSessionCalled).toBe(false);
});

test("a public GET image request never reads the cookie header", async () => {
	const request = new CookieCountingRequest("http://localhost/v1/images/cache/poster.webp", {
		headers: { cookie: "session_token=abc; current_profile_id=profile-1" },
	});

	const response = await probeApp().handle(request);

	expect(response.status).toBe(200);
	expect(request.cookieReads).toBe(0);

	// The counter itself is live: a direct read registers.
	request.headers.get("cookie");
	expect(request.cookieReads).toBe(1);
});

test("a public GET image request reads no cookie header with the cookie-scheme middleware mounted", async () => {
	const app = new Elysia()
		.use(cookieSchemeMiddleware)
		.use(domainErrorsMiddleware)
		.use(authMiddleware)
		.get("/v1/images/*", () => ({ ok: true }));
	const request = new CookieCountingRequest("http://localhost/v1/images/cache/poster.webp", {
		headers: { cookie: "better-auth.session_token=abc; current_profile_id=profile-1" },
	});

	const response = await app.handle(request);

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ ok: true });
	expect(request.cookieReads).toBe(0);

	// The counter itself is live: a direct read registers.
	request.headers.get("cookie");
	expect(request.cookieReads).toBe(1);
});

test("the first current_profile_id cookie wins over a later duplicate", async () => {
	mockSession();
	const profiles: Record<string, ProfileRow> = {
		"profile-1": createMockProfile({ id: "profile-1", userId: "user-1" }),
		"profile-2": createMockProfile({ id: "profile-2", userId: "user-2" }),
	};
	stubs.push(stubMethod(profilesRepository, "findByPrimaryIdCached", async (id: string) => profiles[id]));

	const foreignFirst = await probeApp().handle(
		new Request("http://localhost/probe", {
			headers: { cookie: "session_token=abc; current_profile_id=profile-2; current_profile_id=profile-1" },
		}),
	);
	expect((await foreignFirst.json()).profileId).toBe(null);

	const ownFirst = await probeApp().handle(
		new Request("http://localhost/probe", {
			headers: { cookie: "session_token=abc; current_profile_id=profile-1; current_profile_id=profile-2" },
		}),
	);
	expect((await ownFirst.json()).profileId).toBe("profile-1");
});

test("profile from the current_profile_id cookie is trusted the same way", async () => {
	mockSession();
	stubs.push(spyOnFindCached(createMockProfile({ id: "profile-1", userId: "user-1" })));

	const response = await probeApp().handle(
		new Request("http://localhost/probe", { headers: { cookie: "session_token=abc; current_profile_id=profile-1" } }),
	);

	expect((await response.json()).profileId).toBe("profile-1");
});

test("auth macro rejects anonymous users with 401", async () => {
	const response = await probeApp().handle(new Request("http://localhost/guarded"));
	expect(response.status).toBe(401);
	expect(await response.json()).toMatchObject({ code: "auth.session_invalid" });
});

test("adminOnly macro rejects non-admin users with 403", async () => {
	mockSession(); // role: "user"
	const response = await probeApp().handle(new Request("http://localhost/admin", { headers: { cookie: "session_token=abc" } }));
	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "auth.admin_required" });
});

test("adminOnly macro admits admins and auth macro admits signed-in users", async () => {
	mockSession({ ...SESSION_USER, role: "admin" });
	const admin = await probeApp().handle(new Request("http://localhost/admin", { headers: { cookie: "session_token=abc" } }));
	expect(await admin.json()).toEqual({ ok: true });

	const guarded = await probeApp().handle(new Request("http://localhost/guarded", { headers: { cookie: "session_token=abc" } }));
	expect(await guarded.json()).toEqual({ ok: true });
});

test("admin fragments need an admin, a writable key and an unlocked profile", () => {
	const open = { lockSwitching: false };
	const locked = { lockSwitching: true };

	expect(adminFragments({ role: "admin" }, undefined, open)).toBe(true);
	expect(adminFragments({ role: "admin" }, { scope: "read_only" }, open)).toBe(false);
	expect(adminFragments({ role: "admin" }, undefined, locked)).toBe(false);
	expect(adminFragments({ role: "user" }, undefined, open)).toBe(false);
});

test("adminOnly macro refuses an admin account acting as a switch-locked profile, and admits it under a policy without the lock", async () => {
	mockSession({ ...SESSION_USER, role: "admin" });
	stubs.push(
		spyOnFindCached(createMockProfile({ id: "profile-1", userId: "user-1", policyId: "policy-kids" })),
		stubMethod(profilePoliciesRepository, "findById", async (id: string) => ({
			id,
			name: "Kids",
			description: null,
			rules: { "profiles.lockSwitching": id === "policy-kids" },
			createdAt: new Date("2026-08-01T00:00:00.000Z"),
			updatedAt: new Date("2026-08-01T00:00:00.000Z"),
		})),
	);
	const asProfile = () =>
		probeApp().handle(new Request("http://localhost/admin", { headers: { cookie: "session_token=abc", "x-profile-id": "profile-1" } }));

	const locked = await asProfile();

	expect(locked.status).toBe(403);
	expect(await locked.json()).toMatchObject({ code: "auth.admin_profile_restricted" });

	stubs.splice(-2, 1)[0]?.restore();
	stubs.push(spyOnFindCached(createMockProfile({ id: "profile-1", userId: "user-1", policyId: "policy-teens" })));

	expect(await (await asProfile()).json()).toEqual({ ok: true });
});

test("adminOnly macro refuses an admin account whose selected PIN-protected profile has no valid unlock", async () => {
	mockSession({ ...SESSION_USER, role: "admin" });
	stubs.push(spyOnFindCached(createMockProfile({ id: "profile-1", userId: "user-1", pin: "hashed-pin" })));

	const response = await probeApp().handle(
		new Request("http://localhost/admin", {
			headers: { cookie: "session_token=abc; current_profile_id=profile-1; profile_unlock=expired" },
		}),
	);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "auth.profile_locked" });
});

test("profileRequired macro rejects signed-in users without an active profile", async () => {
	mockSession();
	stubs.push(spyOnFindCached(null));

	const response = await probeApp().handle(new Request("http://localhost/profiled", { headers: { cookie: "session_token=abc" } }));
	expect(response.status).toBe(401);
	expect(await response.json()).toMatchObject({ code: "auth.profile_required" });
});

test("a read-only API key is refused on writes with 403 and never reaches the handler", async () => {
	stubs.push(
		stubMethod(apiKeysService, "authenticate", async () => ({
			id: "key-2",
			scope: "read_only",
			user: { id: "user-1", name: "User", email: "user@example.com", role: "user" },
		})),
	);

	const response = await probeApp().handle(
		new Request("http://localhost/v1/images/cache/poster.webp", {
			method: "POST",
			headers: { "x-api-key": "rv_read" },
		}),
	);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "api_key.read_only" });
});

/** An app whose handlers answer what `peekResolvedSession` sees for the handler's own request. */
function peekApp() {
	const answered = ({ request }: { request: Request }) => {
		const peeked = peekResolvedSession(request);

		return { userId: peeked?.user?.id ?? null, profileId: peeked?.profile?.id ?? null, peekMiss: peeked === undefined };
	};

	return new Elysia().use(domainErrorsMiddleware).use(authMiddleware).get("/probe-peek", answered).get("/v1/health/live", answered);
}

test("peeking a signed-in request returns the verdict the derive resolved for it", async () => {
	mockSession();
	stubs.push(spyOnFindCached(createMockProfile({ id: "profile-1", userId: "user-1" })));

	const response = await peekApp().handle(
		new Request("http://localhost/probe-peek", { headers: { cookie: "session_token=abc; current_profile_id=profile-1" } }),
	);

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ userId: "user-1", profileId: "profile-1", peekMiss: false });
});

test("peeking a credential-less request returns its anonymous verdict instead of a miss", async () => {
	const response = await peekApp().handle(new Request("http://localhost/probe-peek"));

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ userId: null, profileId: null, peekMiss: false });
});

test("peeking a credentialed liveness probe returns the verdict the derive resolved for it", async () => {
	mockSession();

	const response = await peekApp().handle(new Request("http://localhost/v1/health/live", { headers: { cookie: "session_token=abc" } }));

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ userId: "user-1", profileId: null, peekMiss: false });
});

function stubFullApiKey(): void {
	stubs.push(
		stubMethod(apiKeysService, "authenticate", async () => ({
			id: "key-1",
			scope: "full",
			user: { id: "user-1", name: "User", email: "user@example.com", role: "user" },
		})),
		stubMethod(usersRepository, "findById", async () => SESSION_USER),
	);
}

test("an API key with a foreign origin is refused before it authenticates", async () => {
	stubFullApiKey();
	const app = probeApp().post("/probe", ({ user }) => ({ userId: user?.id ?? null }));

	const response = await app.handle(
		new Request("http://localhost/probe", {
			method: "POST",
			headers: { "x-api-key": "rv_test", origin: "http://evil.example" },
		}),
	);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ statusCode: 403, code: "auth.origin_denied" });
});

test("a GET API key with a foreign origin is refused as well", async () => {
	stubFullApiKey();

	const response = await probeApp().handle(
		new Request("http://localhost/probe", { headers: { "x-api-key": "rv_test", origin: "http://evil.example" } }),
	);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ statusCode: 403, code: "auth.origin_denied" });
});

test("an origin-less API key still authenticates", async () => {
	stubFullApiKey();

	const response = await probeApp().handle(new Request("http://localhost/probe", { headers: { "x-api-key": "rv_test" } }));

	expect(await response.json()).toEqual({ userId: "user-1", role: "user", hasSession: false, profileId: null });
});

test("API keys cannot select a PIN-protected profile, even with an unlock cookie", async () => {
	const [{ signProfileUnlock, profilePinFingerprint, PROFILE_UNLOCK_COOKIE }, { env }] = await Promise.all([
		import("@/utils/profiles/profile-unlock.utils"),
		import("@/config/env.config"),
	]);

	stubs.push(
		stubMethod(apiKeysService, "authenticate", async () => ({
			id: "key-1",
			scope: "read_only",
			user: { id: "user-1", name: "User", email: "user@example.com", role: "user" },
		})),
		stubMethod(usersRepository, "findById", async () => SESSION_USER),
	);
	const profile = createMockProfile({ pin: "hashed-pin" });
	stubs.push(spyOnFindCached(profile));

	const apiKeyHeaders = { "x-api-key": "rv_test", "x-profile-id": profile.id };

	const locked = await probeApp().handle(new Request("http://localhost/probe", { headers: apiKeyHeaders }));
	expect((await locked.json()).profileId).toBe(null);

	const unlock = signProfileUnlock(profile.id, "session-1", env.BETTER_AUTH_SECRET, profilePinFingerprint(profile.pin));
	const unlocked = await probeApp().handle(
		new Request("http://localhost/probe", {
			headers: { ...apiKeyHeaders, cookie: `${PROFILE_UNLOCK_COOKIE}=${unlock}` },
		}),
	);
	expect((await unlocked.json()).profileId).toBe(null);
});

function spyOnFindCached(value: ProfileRow | null) {
	return stubMethod(profilesRepository, "findByPrimaryIdCached", async () => value ?? undefined);
}
