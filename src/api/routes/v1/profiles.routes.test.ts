import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/domain-errors.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilesRepository } from "@/repositories/profiles.repository";
import { hashProfilePin } from "@/utils/crypto.utils";
import { stubSignedInSession } from "../../../../tests/helpers/better-auth-session.helper";
import type { MethodStub } from "../../../../tests/helpers/method-stub.helper";
import { insertProfilePolicies } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";

const UNLOCK_TOKEN_FORMAT = /^profile-3\.\d+\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+$/;

const { profilesRoutes } = await import("./profiles.routes");
const app = new Elysia().use(domainErrorsMiddleware).use(profilesRoutes);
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
});

/** Signed in as user-1; the profile rows are real and seeded in beforeEach. */
function signInAsUser1(): void {
	stubs.push(stubSignedInSession("user-1"));
}

test("profile preferences endpoint rejects unauthenticated requests", async () => {
	const response = await app.handle(new Request("http://localhost/profiles/profile-1/preferences"));

	expect(response.status).toBe(401);
});

test("profile preferences store an update and read it back for an authorized profile", async () => {
	signInAsUser1();

	const patch = await app.handle(
		new Request("http://localhost/profiles/profile-1/preferences", {
			method: "PATCH",
			headers: { "content-type": "application/json", authorization: "Bearer test" },
			body: JSON.stringify({ theme: "dark", autoplay: true, audioLanguage: "pl" }),
		}),
	);

	expect(patch.status).toBe(200);
	expect(await patch.json()).toMatchObject({ profileId: "profile-1", theme: "dark", autoplay: true, audioLanguage: "pl" });

	const get = await app.handle(
		new Request("http://localhost/profiles/profile-1/preferences", { headers: { authorization: "Bearer test" } }),
	);

	expect(get.status).toBe(200);
	expect(await get.json()).toMatchObject({ profileId: "profile-1", theme: "dark", audioLanguage: "pl" });
});

test("the audio language mode survives a save and a read of profile preferences", async () => {
	signInAsUser1();

	const patch = await app.handle(
		new Request("http://localhost/profiles/profile-1/preferences", {
			method: "PATCH",
			headers: { "content-type": "application/json", authorization: "Bearer test" },
			body: JSON.stringify({ audioLanguageMode: "original" }),
		}),
	);
	expect(patch.status).toBe(200);
	expect(((await patch.json()) as { audioLanguageMode: string }).audioLanguageMode).toBe("original");

	const get = await app.handle(
		new Request("http://localhost/profiles/profile-1/preferences", { headers: { authorization: "Bearer test" } }),
	);

	expect(get.status).toBe(200);
	expect(((await get.json()) as { audioLanguageMode: string }).audioLanguageMode).toBe("original");
});

test("resetting preferences restores the pinned audio language mode", async () => {
	signInAsUser1();
	await app.handle(
		new Request("http://localhost/profiles/profile-1/preferences", {
			method: "PATCH",
			headers: { "content-type": "application/json", authorization: "Bearer test" },
			body: JSON.stringify({ audioLanguageMode: "profile" }),
		}),
	);

	const reset = await app.handle(
		new Request("http://localhost/profiles/profile-1/preferences", { method: "DELETE", headers: { authorization: "Bearer test" } }),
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
		new Request("http://localhost/profiles/switch", {
			method: "POST",
			headers: { "content-type": "application/json", authorization: "Bearer test", "x-client-shell": "native" },
			body: JSON.stringify({ profileId: "profile-3", pin: "1234" }),
		}),
	);
	const nativeBody = (await native.json()) as { success: boolean; unlockToken?: string };

	expect(native.status).toBe(200);
	expect(nativeBody.unlockToken).toMatch(UNLOCK_TOKEN_FORMAT);
	expect(native.headers.getSetCookie().join("\n")).toContain(`profile_unlock=${nativeBody.unlockToken}`);

	const browser = await app.handle(
		new Request("http://localhost/profiles/switch", {
			method: "POST",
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
	return new Request("http://localhost/profiles/switch", {
		method: "POST",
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

const REMOVED_PROFILE_COOKIE = /current_profile_id=;.*(Max-Age=0|Expires=)/i;

async function deleteProfile(profileId: string): Promise<Response> {
	return await app.handle(
		new Request(`http://localhost/profiles/${profileId}`, {
			method: "DELETE",
			headers: { authorization: "Bearer test", cookie: "current_profile_id=profile-1; profile_unlock=proof" },
		}),
	);
}

test("deleting the active profile clears its profile cookies, while deleting another profile leaves them", async () => {
	signInAsUser1();

	const other = await deleteProfile("profile-2");

	expect(other.status).toBe(200);
	expect(other.headers.getSetCookie().join("\n")).not.toContain("current_profile_id=");

	const active = await deleteProfile("profile-1");

	expect(active.status).toBe(200);
	const cleared = active.headers.getSetCookie().join("\n");
	expect(cleared).toContain("current_profile_id=");
	expect(cleared).toMatch(REMOVED_PROFILE_COOKIE);
	expect(await client().select().from(schema.profiles).all()).toEqual([]);
});
