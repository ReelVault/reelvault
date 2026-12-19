import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { hashProfilePin } from "@/utils/crypto/crypto.utils";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import { insertProfilePolicies, insertSessions } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";

const UNLOCK_TOKEN_FORMAT = /^profile-3\.\d+\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const CLEARED_UNLOCK_COOKIE = /^profile_unlock=;.*Max-Age=0/;

const { profilesRoutes, meSessionRoutes, profileReferenceRoutes } = await import("./profiles.routes");
const { profilePoliciesRoutes } = await import("./profile-policies.routes");
const app = new Elysia()
	.use(domainErrorsMiddleware)
	.use(profilesRoutes)
	.use(meSessionRoutes)
	.use(profileReferenceRoutes)
	.use(profilePoliciesRoutes);
const { client } = useTestDatabase();

const PROFILE_IDS = ["profile-1", "profile-2", "profile-3"];
const stubs: MethodStub[] = [];

beforeEach(async () => {
	// The auth hot path caches profile rows process-wide, so a fresh per-test database must not read a copy another test left behind.
	for (const id of PROFILE_IDS) profilesRepository.invalidateCached(id);
	await client().insert(schema.users).values({ id: "user-1", name: "User", email: "user@example.com", emailVerified: true });
	await client()
		.insert(schema.profiles)
		.values([
			{ id: "profile-1", userId: "user-1", name: "Ada" },
			{ id: "profile-2", userId: "user-1", name: "Bob" },
		]);
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	for (const id of PROFILE_IDS) profilesRepository.invalidateCached(id);
	systemSettingsStore.clearRuntimeValues();
});

/** Signed in as user-1; the profile rows are real and seeded in beforeEach. */
function signInAsUser1(): void {
	stubs.push(stubSignedInSession("user-1"));
}

test("profile preferences endpoint rejects unauthenticated requests", async () => {
	const response = await app.handle(new Request("http://localhost/me/profiles/profile-1/preferences"));

	expect(response.status).toBe(401);
});

test("a signed-in member without admin permissions lists every policy in its wire shape", async () => {
	await insertProfilePolicies(client(), {
		id: "policy-kids",
		name: "Kids",
		description: "Under 12",
		rules: { "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"] },
		createdAt: new Date("2026-01-01T00:00:00.000Z"),
		updatedAt: new Date("2026-01-02T03:04:05.000Z"),
	});
	await client().update(schema.profiles).set({ policyId: "policy-kids" }).where(eq(schema.profiles.id, "profile-1"));
	signInAsUser1();

	const response = await app.handle(new Request("http://localhost/profile-policies", { headers: { authorization: "Bearer test" } }));

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual([
		{
			id: "policy-kids",
			name: "Kids",
			description: "Under 12",
			rules: { "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"] },
			profileCount: 1,
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-02T03:04:05.000Z",
		},
	]);
});

test("POST /profiles answers 201 with the created profile", async () => {
	signInAsUser1();

	const response = await app.handle(
		new Request("http://localhost/me/profiles", {
			method: "POST",
			headers: { "content-type": "application/json", authorization: "Bearer test" },
			body: JSON.stringify({ name: "Cy" }),
		}),
	);

	expect(response.status).toBe(201);
	expect(await response.json()).toMatchObject({ name: "Cy", userId: "user-1" });
});

test("profile preferences store an update and read it back for an authorized profile", async () => {
	signInAsUser1();

	const patch = await app.handle(
		new Request("http://localhost/me/profiles/profile-1/preferences", {
			method: "PATCH",
			headers: { "content-type": "application/json", authorization: "Bearer test" },
			body: JSON.stringify({ theme: "dark", autoplay: true, audioLanguage: "pl" }),
		}),
	);

	expect(patch.status).toBe(200);
	expect(await patch.json()).toMatchObject({ profileId: "profile-1", theme: "dark", autoplay: true, audioLanguage: "pl" });

	const get = await app.handle(
		new Request("http://localhost/me/profiles/profile-1/preferences", { headers: { authorization: "Bearer test" } }),
	);

	expect(get.status).toBe(200);
	expect(await get.json()).toMatchObject({ profileId: "profile-1", theme: "dark", audioLanguage: "pl" });
});

test("the audio language mode survives a save and a read of profile preferences", async () => {
	signInAsUser1();

	const patch = await app.handle(
		new Request("http://localhost/me/profiles/profile-1/preferences", {
			method: "PATCH",
			headers: { "content-type": "application/json", authorization: "Bearer test" },
			body: JSON.stringify({ audioLanguageMode: "original" }),
		}),
	);
	expect(patch.status).toBe(200);
	expect(((await patch.json()) as { audioLanguageMode: string }).audioLanguageMode).toBe("original");

	const get = await app.handle(
		new Request("http://localhost/me/profiles/profile-1/preferences", { headers: { authorization: "Bearer test" } }),
	);

	expect(get.status).toBe(200);
	expect(((await get.json()) as { audioLanguageMode: string }).audioLanguageMode).toBe("original");
});

test("resetting preferences restores the pinned audio language mode", async () => {
	signInAsUser1();
	await app.handle(
		new Request("http://localhost/me/profiles/profile-1/preferences", {
			method: "PATCH",
			headers: { "content-type": "application/json", authorization: "Bearer test" },
			body: JSON.stringify({ audioLanguageMode: "profile" }),
		}),
	);

	const reset = await app.handle(
		new Request("http://localhost/me/profiles/profile-1/preferences", { method: "DELETE", headers: { authorization: "Bearer test" } }),
	);

	expect(reset.status).toBe(200);
	expect(((await reset.json()) as { audioLanguageMode: string }).audioLanguageMode).toBe("pinned");
});

test("profile switch returns the unlock token in the body only for native shells", async () => {
	signInAsUser1();
	await client()
		.insert(schema.profiles)
		.values({ id: "profile-3", userId: "user-1", name: "Cy", pin: (await hashProfilePin("1234")) ?? null });

	const native = await app.handle(
		new Request("http://localhost/me/sessions/current", {
			method: "PATCH",
			headers: { "content-type": "application/json", authorization: "Bearer test", "x-client-shell": "native" },
			body: JSON.stringify({ profileId: "profile-3", pin: "1234" }),
		}),
	);
	const nativeBody = (await native.json()) as { success: boolean; unlockToken?: string };

	expect(native.status).toBe(200);
	expect(nativeBody.unlockToken).toMatch(UNLOCK_TOKEN_FORMAT);
	expect(native.headers.getSetCookie().join("\n")).toContain(`profile_unlock=${nativeBody.unlockToken}`);

	const browser = await app.handle(
		new Request("http://localhost/me/sessions/current", {
			method: "PATCH",
			headers: { "content-type": "application/json", authorization: "Bearer test" },
			body: JSON.stringify({ profileId: "profile-3", pin: "1234" }),
		}),
	);

	expect(browser.status).toBe(200);
	expect(await browser.json()).toEqual({ success: true });
	expect(browser.headers.getSetCookie().join("\n")).toContain("profile_unlock=");
});

async function seedSwitchProfiles(): Promise<void> {
	await insertProfilePolicies(client(), { id: "policy-locked", name: "Locked", rules: { "profiles.lockSwitching": true } });
	await client().update(schema.profiles).set({ policyId: "policy-locked" }).where(eq(schema.profiles.id, "profile-1"));
	profilesRepository.invalidateCached("profile-1");
	await client()
		.insert(schema.profiles)
		.values({ id: "profile-3", userId: "user-1", name: "Cy", pin: (await hashProfilePin("1234")) ?? null });
}

function switchFromKids(pin?: string): Request {
	return new Request("http://localhost/me/sessions/current", {
		method: "PATCH",
		headers: {
			"content-type": "application/json",
			authorization: "Bearer test",
			cookie: "current_profile_id=profile-1",
		},
		body: JSON.stringify({ profileId: "profile-3", ...(pin ? { pin } : {}) }),
	});
}

test("a locked profile selection refuses the switch to a PIN-protected adult profile without its PIN", async () => {
	signInAsUser1();
	await seedSwitchProfiles();

	const response = await app.handle(switchFromKids());

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "profile.switch_locked" });
});

test("a locked profile selection switches to the adult profile when its PIN is supplied", async () => {
	signInAsUser1();
	await seedSwitchProfiles();

	const response = await app.handle(switchFromKids("1234"));

	expect(response.status).toBe(200);
	expect(response.headers.getSetCookie().join("\n")).toContain("profile_unlock=");
});

/** A switch request that names no active profile, as a client that dropped its cookie sends it. */
function switchWithoutCookie(profileId: string, pin?: string): Request {
	return new Request("http://localhost/me/sessions/current", {
		method: "PATCH",
		headers: { "content-type": "application/json", authorization: "Bearer test" },
		body: JSON.stringify({ profileId, ...(pin ? { pin } : {}) }),
	});
}

async function enterLockedProfile(): Promise<void> {
	signInAsUser1();
	await seedSwitchProfiles();
	await insertSessions(client(), {
		id: "user-1-session",
		userId: "user-1",
		token: "token-1",
		expiresAt: new Date("2099-01-01T00:00:00.000Z"),
	});
	expect((await app.handle(switchWithoutCookie("profile-1"))).status).toBe(200);
}

test("a session that entered a switch-locked profile stays in it after the profile cookie is dropped", async () => {
	await enterLockedProfile();

	const response = await app.handle(switchWithoutCookie("profile-2"));

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "profile.pin_required" });
	expect(await client().select().from(schema.profileSessionLocks).all()).toMatchObject([
		{ sessionId: "user-1-session", profileId: "profile-1" },
	]);
});

test("a session held in a restricted profile cannot change another profile's PIN after dropping the cookie", async () => {
	await enterLockedProfile();

	const response = await app.handle(
		new Request("http://localhost/me/profiles/profile-3", {
			method: "PATCH",
			headers: { "content-type": "application/json", authorization: "Bearer test" },
			body: JSON.stringify({ pin: "9999" }),
		}),
	);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "profile.management_restricted" });
});

test("creating an unrestricted profile from a locked profile selection answers 403 and stores nothing", async () => {
	signInAsUser1();
	await seedSwitchProfiles();

	const response = await app.handle(
		new Request("http://localhost/me/profiles", {
			method: "POST",
			headers: { "content-type": "application/json", authorization: "Bearer test", cookie: "current_profile_id=profile-1" },
			body: JSON.stringify({ name: "Escape", pin: "1234", policyId: null }),
		}),
	);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "profile.management_restricted" });
	expect((await client().select().from(schema.profiles).all()).map((row) => row.name).toSorted()).toEqual(["Ada", "Bob", "Cy"]);
});

test("a restricted profile selection updating a sibling profile's preferences answers 403", async () => {
	signInAsUser1();
	await seedSwitchProfiles();

	const response = await app.handle(
		new Request("http://localhost/me/profiles/profile-2/preferences", {
			method: "PATCH",
			headers: { "content-type": "application/json", authorization: "Bearer test", cookie: "current_profile_id=profile-1" },
			body: JSON.stringify({ theme: "dark" }),
		}),
	);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "profile.management_restricted" });
});

test("a locked selected profile cannot change profiles even when it comes from an admin account", async () => {
	stubs.push(stubSignedInSession("user-1", "admin"));
	await client()
		.update(schema.profiles)
		.set({ pin: (await hashProfilePin("1234")) ?? null })
		.where(eq(schema.profiles.id, "profile-1"));
	profilesRepository.invalidateCached("profile-1");
	await insertSessions(client(), {
		id: "user-1-session",
		userId: "user-1",
		token: "token-lock",
		expiresAt: new Date("2099-01-01T00:00:00.000Z"),
	});

	const response = await app.handle(
		new Request("http://localhost/me/profiles/profile-2", {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer test",
				cookie: "current_profile_id=profile-1; profile_unlock=expired",
			},
			body: JSON.stringify({ pin: null }),
		}),
	);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "profile.management_restricted" });
	expect((await client().select().from(schema.profiles).all()).find((row) => row.id === "profile-2")?.pin).toBeNull();
});

test("switching to an unprotected profile clears the unlock cookie with the shared cookie domain", async () => {
	signInAsUser1();
	systemSettingsStore.setRuntimeValue("network.trustLocalNetworks", true);
	systemSettingsStore.setRuntimeValue("network.shareCookiesAcrossSubdomains", true);

	const response = await app.handle(
		new Request("http://localhost/me/sessions/current", {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer test",
				origin: "https://rv.lan",
				cookie: "current_profile_id=profile-1; profile_unlock=old",
			},
			body: JSON.stringify({ profileId: "profile-2" }),
		}),
	);

	expect(response.status).toBe(200);
	const cleared = response.headers.getSetCookie().find((cookie) => cookie.startsWith("profile_unlock="));
	expect(cleared).toMatch(CLEARED_UNLOCK_COOKIE);
	expect(cleared).toContain("Domain=.rv.lan");
});

test("a restricted profile selection updating its own preferences answers 200", async () => {
	signInAsUser1();
	await seedSwitchProfiles();

	const response = await app.handle(
		new Request("http://localhost/me/profiles/profile-1/preferences", {
			method: "PATCH",
			headers: { "content-type": "application/json", authorization: "Bearer test", cookie: "current_profile_id=profile-1" },
			body: JSON.stringify({ theme: "dark" }),
		}),
	);

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ profileId: "profile-1", theme: "dark" });
});

test("a switch that passes the target PIN releases the session lock", async () => {
	await enterLockedProfile();

	expect((await app.handle(switchWithoutCookie("profile-3", "1234"))).status).toBe(200);

	expect(await client().select().from(schema.profileSessionLocks).all()).toEqual([]);
	expect((await app.handle(switchWithoutCookie("profile-2"))).status).toBe(200);
});

const REMOVED_PROFILE_COOKIE = /current_profile_id=;.*(Max-Age=0|Expires=)/i;

async function deleteProfile(profileId: string): Promise<Response> {
	return await app.handle(
		new Request(`http://localhost/me/profiles/${profileId}`, {
			method: "DELETE",
			headers: { authorization: "Bearer test", cookie: "current_profile_id=profile-1; profile_unlock=proof" },
		}),
	);
}

test("deleting the active profile clears its profile cookies, while deleting another profile leaves them", async () => {
	signInAsUser1();

	const other = await deleteProfile("profile-2");

	expect(other.status).toBe(204);
	expect(other.headers.getSetCookie().join("\n")).not.toContain("current_profile_id=");

	const active = await deleteProfile("profile-1");

	expect(active.status).toBe(204);
	const cleared = active.headers.getSetCookie().join("\n");
	expect(cleared).toContain("current_profile_id=");
	expect(cleared).toMatch(REMOVED_PROFILE_COOKIE);
	expect(await client().select().from(schema.profiles).all()).toEqual([]);
});

interface ProfileByIdBody {
	id: string;
	userId: string;
	name: string;
	hasPin: boolean;
	preferences?: {
		profileId: string;
		theme: string;
		audioLanguageMode: string;
	};
}

const PROFILE_CORE_KEYS = "avatarUrl,createdAt,hasPin,id,name,policyId,updatedAt,userId";

function profileByIdRequest(query = ""): Request {
	return new Request(`http://localhost/me/profiles/profile-1${query}`, { headers: { authorization: "Bearer test" } });
}

test("a profile answers exactly its core row without its preferences", async () => {
	signInAsUser1();

	const response = await app.handle(profileByIdRequest());
	const body: ProfileByIdBody = await response.json();

	expect(response.status).toBe(200);
	expect(Object.keys(body).toSorted().join(",")).toBe(PROFILE_CORE_KEYS);
	expect(body.id).toBe("profile-1");
	expect(body.userId).toBe("user-1");
	expect(body.name).toBe("Ada");
	expect(body.hasPin).toBe(false);
	expect(body).not.toHaveProperty("preferences");
});

test("fields projects a profile answer to only the asked fields", async () => {
	signInAsUser1();

	const response = await app.handle(profileByIdRequest("?fields=hasPin"));
	const body: { hasPin?: boolean } = await response.json();

	expect(response.status).toBe(200);
	expect(body).toEqual({ hasPin: false });
});

test("fields projects each profile row in the list answer", async () => {
	signInAsUser1();

	const response = await app.handle(
		new Request("http://localhost/me/profiles?fields=id,name", { headers: { authorization: "Bearer test" } }),
	);
	const body: { data: Array<{ id: string; name: string }> } = await response.json();

	expect(response.status).toBe(200);
	expect(body.data.map((row) => `${row.id}:${row.name}`).toSorted()).toEqual(["profile-1:Ada", "profile-2:Bob"]);
	expect(Object.keys(body.data[0] ?? {}).toSorted()).toEqual(["id", "name"]);
});

test("fields projects the created profile answer to only the asked fields", async () => {
	signInAsUser1();

	const response = await app.handle(
		new Request("http://localhost/me/profiles?fields=name", {
			method: "POST",
			headers: { "content-type": "application/json", authorization: "Bearer test" },
			body: JSON.stringify({ name: "Cy" }),
		}),
	);

	expect(response.status).toBe(201);
	expect(await response.json()).toEqual({ name: "Cy" });
});

test("include=preferences adds only the profile's preferences, as the preferences route returns them", async () => {
	signInAsUser1();
	await app.handle(
		new Request("http://localhost/me/profiles/profile-1/preferences", {
			method: "PATCH",
			headers: { "content-type": "application/json", authorization: "Bearer test" },
			body: JSON.stringify({ theme: "dark" }),
		}),
	);

	const response = await app.handle(profileByIdRequest("?include=preferences"));
	const body: ProfileByIdBody = await response.json();

	expect(response.status).toBe(200);
	expect(Object.keys(body).toSorted().join(",")).toBe("avatarUrl,createdAt,hasPin,id,name,policyId,preferences,updatedAt,userId");
	expect(body.preferences?.profileId).toBe("profile-1");
	expect(body.preferences?.theme).toBe("dark");
	expect(body.preferences?.audioLanguageMode).toBe("pinned");
	expect(
		Object.keys(body.preferences ?? {})
			.toSorted()
			.join(","),
	).toBe(
		"audioLanguage,audioLanguageMode,autoForcedSubtitles,autoSkipCredits,autoSkipIntro,autoSkipRecap,autoplay,continueWatchingMinutes,forcedSubtitlesOnly,hdrMode,hiddenPages,hideRatingOverlay,language,maxStreamingBitrateKbps,mutedNotificationTypes,preferHearingImpaired,profileId,resumeRewindSeconds,subtitleBackground,subtitleColor,subtitleFallbackLanguages,subtitleLanguage,subtitlePosition,subtitleSize,subtitlesEnabled,theme",
	);
});

test("an unknown profile include name is refused with validation.invalid_include", async () => {
	signInAsUser1();

	const response = await app.handle(profileByIdRequest("?include=secrets"));
	const body: { code: string } = await response.json();

	expect(response.status).toBe(400);
	expect(body.code).toBe("validation.invalid_include");
});

test("include=preferences answers entity.not_found for a missing profile", async () => {
	signInAsUser1();

	const response = await app.handle(
		new Request("http://localhost/me/profiles/profile-missing?include=preferences", { headers: { authorization: "Bearer test" } }),
	);

	expect(response.status).toBe(404);
	expect(await response.json()).toMatchObject({
		code: "entity.not_found",
		params: { entityType: "Profile", entityId: "profile-missing" },
	});
});

test("include=preferences refuses another account's profile with profile.not_owned", async () => {
	await client().insert(schema.users).values({ id: "user-2", name: "Other", email: "other@example.com", emailVerified: true });
	await client().insert(schema.profiles).values({ id: "profile-3", userId: "user-2", name: "Eve" });
	signInAsUser1();

	const response = await app.handle(
		new Request("http://localhost/me/profiles/profile-3?include=preferences", { headers: { authorization: "Bearer test" } }),
	);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "profile.not_owned" });
});
