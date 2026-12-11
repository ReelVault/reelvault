import { afterEach, expect, test } from "bun:test";
import type { User } from "@reelvault/sdk/common";
import { systemSettingsStore } from "@/config/system-settings.store";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { healthService } from "@/services/server/health.service";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { insertProfilePolicies, insertProfiles, insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { buildBootstrap } from "./bootstrap.service";

const db = useTestDatabase();
const stubs: MethodStub[] = [];

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.clearRuntimeValues();
});

const NOW = new Date("2026-01-01T00:00:00.000Z");
const user: User = {
	id: "user-1",
	name: "Ada",
	email: "ada@example.com",
	emailVerified: true,
	image: null,
	role: "user",
	banned: false,
	banReason: null,
	banExpires: null,
	twoFactorEnabled: false,
	sessionLifetimeSeconds: null,
	sessionIdleSeconds: null,
	createdAt: NOW,
	updatedAt: NOW,
};

/** The health probe touches ffmpeg and the host filesystem; bootstrap only reads its status. */
function stubHealth(): void {
	stubs.push(stubMethod(healthService, "check", () => Promise.resolve({ status: "ok" })));
}

async function seedProfile(values: { id: string; name: string }, rules?: Record<string, unknown>) {
	await insertUsers(db.client(), { id: user.id, name: user.name, email: user.email, emailVerified: true });
	if (rules) await insertProfilePolicies(db.client(), { id: `policy-${values.id}`, name: `Policy ${values.name}`, rules });
	await insertProfiles(db.client(), { userId: user.id, ...values, policyId: rules ? `policy-${values.id}` : null });
	const profile = await profilesRepository.findByPrimaryId({ primaryId: values.id });
	if (!profile) throw new Error(`Profile ${values.id} was not stored`);

	return profile;
}

test("a policy that blocks playback reaches the session profile and hides only the player", async () => {
	stubHealth();
	const profile = await seedProfile({ id: "locked", name: "Locked" }, { "playback.block": true });

	const bootstrap = await buildBootstrap(user, profile);

	expect(bootstrap.session?.profile?.policyId).toBe("policy-locked");
	expect(bootstrap.session?.profile?.policy).toMatchObject({
		id: "policy-locked",
		name: "Policy Locked",
		rules: { "playback.block": true, "content.restrictRatings": false, "downloads.block": false },
	});
	expect(bootstrap.navigation.hidden).toContain("player");
	expect(bootstrap.navigation.hidden).not.toContain("library");
});

test("a rating policy publishes its allow-list with every other rule at its default", async () => {
	stubHealth();
	const profile = await seedProfile(
		{ id: "kids", name: "Kids" },
		{ "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"], "content.includeUnrated": false },
	);

	const bootstrap = await buildBootstrap(user, profile);

	expect(bootstrap.session?.profile?.policy.rules).toMatchObject({
		"content.restrictRatings": true,
		"content.allowedRatings": ["G", "PG"],
		"content.includeUnrated": false,
		"playback.block": false,
		"profiles.blockCreation": false,
		"profiles.lockSwitching": false,
	});
	expect(bootstrap.navigation.user).toContain("player");
	expect(bootstrap.navigation.hidden).not.toContain("player");
});

test("an admin account acting as a switch-locked profile is offered no admin permissions or pages", async () => {
	stubHealth();
	const admin: User = { ...user, role: "admin" };
	const locked = await seedProfile({ id: "kids", name: "Kids" }, { "profiles.lockSwitching": true });

	const bootstrap = await buildBootstrap(admin, locked);

	expect(bootstrap.session?.permissions).toEqual(["playback.play", "watchlist.manage.own"]);
	expect(bootstrap.navigation.admin).toEqual([]);
	expect(bootstrap.navigation.hidden).toContain("admin.settings");
});

test("an anonymous bootstrap carries no policy hint", async () => {
	stubHealth();

	const bootstrap = await buildBootstrap(null, null);

	expect(bootstrap.session).toBeNull();
	expect(bootstrap.navigation.user).toEqual([]);
});
